import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Engine, RequestError } from "../src/engine.ts";
import {
  classifyFailure,
  createCliAdapter,
  LiveUsage,
  LiveUsageError,
  LocalServers,
  ModelLists,
  RateLimitError,
} from "model-backends";
import type { ListedModel, SpawnFn } from "model-backends";
import { McpHub } from "../src/mcp.ts";
import { PriceList } from "../src/pricing.ts";
import { BackendError } from "../src/types.ts";
import type {
  RoutedBackend,
  Config,
  Effort,
  LimitUsage,
  Priority,
  RunEvent,
  RunRequest,
} from "../src/types.ts";
import { unattendedSettings } from "../src/trim-checks.ts";
import { UsageLedger } from "model-backends";
import {
  antFolder,
  fails,
  makeAccount,
  makeBackend,
  makeConfig,
  removeAntFolders,
  replies,
  scriptedAdapters,
} from "./helpers.ts";
import type { Script } from "./helpers.ts";

after(removeAntFolders);

const NOW = Date.UTC(2026, 10, 23, 12);
const ask = (content: string, hints: RunRequest["hints"] = {}): RunRequest => ({
  messages: [{ role: "user", content }],
  hints,
});

function setup(
  config: Config,
  scripts: Record<string, Script>,
  mcp?: McpHub,
  liveUsage?: LiveUsage,
  prices?: PriceList,
) {
  const ledger = new UsageLedger(":memory:");
  const { adapters, calls } = scriptedAdapters(scripts);
  const engine = new Engine({
    config,
    ledger,
    adapters,
    mcp,
    liveUsage,
    prices,
    env: {},
    now: () => NOW,
  });
  return { engine, ledger, calls };
}

async function collect(engine: Engine, request: RunRequest): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  for await (const event of engine.run(request, new AbortController().signal)) events.push(event);
  return events;
}

const outputOf = (events: RunEvent[]) =>
  events.map((event) => (event.type === "text" ? event.text : "")).join("");
const eventOf = <T extends RunEvent["type"]>(events: RunEvent[], type: T) =>
  events.find((event) => event.type === type) as Extract<RunEvent, { type: T }> | undefined;

function twoBackends(): RoutedBackend[] {
  return [
    makeBackend({ id: "best", skills: { code: 10, chat: 9 } }),
    makeBackend({ id: "next", skills: { code: 6, chat: 6 } }),
  ];
}

test("the decision model's valid pick is used", async () => {
  const backends = [...twoBackends(), makeBackend({ id: "router", skills: { chat: 1 } })];
  const { engine, calls } = setup(makeConfig(backends, undefined, ["router"]), {
    router: replies('{"task":"code","complexity":2,"backend":"next","reason":"good enough"}'),
    next: replies("from next"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  const decision = eventOf(events, "decision")?.decision;
  assert.equal(decision?.backend, "next");
  assert.equal(decision?.decidedBy, "router");
  assert.equal(outputOf(events), "from next");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["router", "next"],
  );
});

test("a decision model's pick that is running low is overruled for a large task only", async () => {
  const accounts = [
    makeAccount("low", { limits: [{ window: "day", requests: 10 }] }),
    makeAccount("full"),
  ];
  const backends = [
    makeBackend({ id: "strong", account: "low", adapter: "claude-cli", skills: { code: 10 } }),
    makeBackend({ id: "steady", account: "full", adapter: "copilot", skills: { code: 8 } }),
    makeBackend({ id: "router", account: "full", skills: { chat: 1 } }),
  ];
  const engineFor = (complexity: number) => {
    const verdict = { task: "code", complexity, backend: "strong", reason: "best coder" };
    const made = setup(makeConfig(backends, accounts, ["router"]), {
      router: replies(JSON.stringify(verdict)),
    });
    // Nine of the ten requests a day used, so 10% is left.
    for (let index = 0; index < 9; index += 1) {
      made.ledger.record({
        ts: NOW,
        account: "low",
        backend: "strong",
        task: "code",
        status: "ok",
        inputTokens: 1,
        outputTokens: 1,
        usd: 0,
        weight: 1,
        latencyMs: 1,
        estimated: false,
      });
    }
    return made.engine;
  };
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-work-"));
  try {
    const large = await engineFor(3).route({ ...ask("Refactor the login flow"), folder });
    assert.equal(large.backend, "steady");
    assert.match(large.reason, /running low on quota for a large task/);

    const small = await engineFor(1).route(ask("Fix this bug"));
    assert.equal(small.backend, "strong");
    assert.equal(small.decidedBy, "router");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the decision model hears which accounts report no usage", async () => {
  const accounts = [makeAccount("capped", { limits: [{ window: "month", usd: 5 }] })];
  const backends = [
    makeBackend({ id: "capped", account: "capped", skills: { code: 9 } }),
    makeBackend({ id: "unknown", skills: { code: 9 } }),
    makeBackend({ id: "jev", adapter: "decisions", trust: "low", skills: {} }),
  ];
  const { engine, calls } = setup(
    makeConfig(backends, [...accounts, makeAccount("main")], ["jev"]),
    { jev: fails(new BackendError("unavailable", "down")) },
  );
  const decision = await engine.route(ask("Fix this bug"));
  const byId = new Map(decision.candidates.map((candidate) => [candidate.id, candidate]));
  assert.equal(byId.get("capped")?.quotaKnown, true);
  assert.equal(byId.get("unknown")?.quotaKnown, false);
  const options = (calls[0]?.input.decision?.questions as Record<string, { criteria: object }>)
    .backend?.criteria as Record<string, { quota: string }>;
  assert.match(options.unknown?.quota ?? "", /usage not reported/);
});

test("a decision model's typed answers pick the backend", async () => {
  const backends = [
    ...twoBackends(),
    makeBackend({ id: "jev", adapter: "decisions", trust: "low", skills: {} }),
  ];
  const answers = {
    backend: { type: "choice", choice: "next", confidence: 0.8 },
    task: { type: "choice", choice: "code" },
    complexity: { type: "score", score: 0.2 },
  };
  const { engine, calls } = setup(makeConfig(backends, undefined, ["jev"]), {
    jev: replies(JSON.stringify(answers)),
    next: replies("from next"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  const decision = eventOf(events, "decision")?.decision;
  assert.equal(decision?.backend, "next");
  assert.equal(decision?.decidedBy, "jev");
  assert.equal(decision?.complexity, 1);
  const sent = calls[0]?.input.decision?.questions as Record<string, { criteria: object }>;
  assert.deepEqual(Object.keys(sent.backend?.criteria ?? {}).sort(), ["best", "next"]);
  assert.equal(outputOf(events), "from next");
});

test("a decision model's probabilities count by how confident it is", async () => {
  const backends = [
    ...twoBackends(),
    makeBackend({ id: "jev", adapter: "decisions", trust: "low", skills: {} }),
  ];
  const route = async (confidence: number, probabilities: Record<string, number>) => {
    const answers = {
      backend: { type: "choice", choice: "next", confidence, probabilities },
      task: { type: "choice", choice: "code" },
      complexity: { type: "score", score: 1 },
    };
    const { engine } = setup(makeConfig(backends, undefined, ["jev"]), {
      jev: replies(JSON.stringify(answers)),
    });
    return engine.route(ask("Fix this bug"));
  };

  // Nearly an even split: the top score stands, and the reason says how unsure the pick was.
  const unsure = await route(0.08, { best: 0.46, next: 0.54 });
  assert.equal(unsure.backend, "best");
  assert.equal(unsure.decidedBy, "heuristic");
  assert.match(unsure.reason, /jev was only 8% confident in next/);

  // A sure pick stands over the top score.
  const sure = await route(0.9, { best: 0.05, next: 0.95 });
  assert.equal(sure.backend, "next");
  assert.equal(sure.decidedBy, "jev");
  assert.match(sure.reason, /Chosen by jev, 90% confident/);
});

/** Routes a prompt with a typed decision model that is 95% sure of `choice`, unless told less. */
async function routeSurePick(
  choice: string,
  {
    used = 0,
    size = 1,
    extra = [] as RoutedBackend[],
    credits = false,
    steady = 8,
    priority = "balanced" as Priority,
    confidence = 0.95,
    probabilities = { [choice]: 1 } as Record<string, number>,
  } = {},
) {
  const reading = (window: LimitUsage["window"], percent: number): LimitUsage => ({
    window,
    metric: "percent",
    used: percent,
    limit: 100,
    remaining: (100 - percent) / 100,
    resetsAt: null,
  });
  const balance: LimitUsage = {
    window: "balance",
    metric: "credits",
    used: 0,
    limit: 50,
    remaining: 1,
    resetsAt: null,
  };
  const accounts = [makeAccount("codex", { liveUsage: { source: "codex" } }), makeAccount("main")];
  const backends = [
    makeBackend({ id: "strong", account: "codex", adapter: "codex", skills: { code: 10 } }),
    makeBackend({ id: "steady", skills: { code: steady } }),
    ...extra,
    makeBackend({ id: "jev", adapter: "decisions", trust: "low", skills: {} }),
  ];
  const config = makeConfig(backends, accounts, ["jev"]);
  if (credits) config.creditAccounts.add("codex");
  const limits = [reading("week", used), ...(credits ? [balance] : [])];
  const liveUsage = new LiveUsage({ codex: async () => limits }, { now: () => NOW });
  const answers = {
    backend: {
      type: "choice",
      choice,
      confidence,
      probabilities,
    },
    task: { type: "choice", choice: "code" },
    complexity: { type: "score", score: size - 1 },
  };
  const scripts = { jev: replies(JSON.stringify(answers)) };
  const { engine } = setup(config, scripts, undefined, liveUsage);
  return engine.route(ask("Fix this bug", { priority }));
}

test("a typed decision model's sure pick that is running low is overruled for its quota", async () => {
  const large = await routeSurePick("strong", { used: 90, size: 3 });
  assert.equal(large.backend, "steady");
  assert.equal(large.decidedBy, "heuristic");
  assert.equal(
    large.reason,
    "Top score for code; jev picked a backend running low on quota for a large task",
  );

  // Under the reserve, even a small task is kept off it, so the size isn't what ruled it out.
  const small = await routeSurePick("strong", { used: 97 });
  assert.equal(small.backend, "steady");
  assert.equal(small.reason, "Top score for code; jev picked a backend running low on quota");
});

test("a typed decision model's sure pick that would spend credits is overruled for that", async () => {
  const decision = await routeSurePick("strong", { used: 100, credits: true });
  assert.equal(decision.backend, "steady");
  assert.equal(
    decision.reason,
    "Top score for code; jev picked a backend that would spend credits while others have quota left",
  );
});

test("a typed decision model's sure pick that can't take the task is overruled for that", async () => {
  const talker = makeBackend({ id: "talker", skills: { chat: 9 } });
  const decision = await routeSurePick("talker", { extra: [talker] });
  assert.equal(decision.backend, "strong");
  assert.equal(decision.reason, "Top score for code; jev picked an ineligible backend");
});

test("a typed decision model's sure pick below the shortlist is overruled for its score", async () => {
  const others = Array.from({ length: 15 }, (_, index) =>
    makeBackend({ id: `other-${index}`, skills: { code: 7 } }),
  );
  const weak = makeBackend({ id: "weak", skills: { code: 1 } });
  const decision = await routeSurePick("weak", { extra: [...others, weak] });
  assert.notEqual(decision.backend, "weak");
  assert.equal(
    decision.reason,
    "Top score for code; jev picked a backend outside the 15 top-scored",
  );
});

test("a blended choice that is neither the pick nor the top score isn't called the top score", async () => {
  const talker = makeBackend({ id: "talker", skills: { chat: 9 } });
  const overruled = await routeSurePick("talker", {
    extra: [talker],
    probabilities: { talker: 0.97, steady: 0.03 },
  });
  assert.equal(overruled.candidates[0]?.id, "strong");
  assert.equal(overruled.backend, "steady");
  assert.equal(overruled.decidedBy, "heuristic");
  assert.equal(
    overruled.reason,
    "Chosen on jev's probabilities and the scores together; jev picked an ineligible backend",
  );

  // A pick that could have been used can lose to a close second with a better score.
  const weak = makeBackend({ id: "weak", skills: { code: 1 } });
  const outscored = await routeSurePick("weak", {
    extra: [weak],
    confidence: 0.6,
    probabilities: { weak: 0.51, steady: 0.49 },
  });
  assert.equal(outscored.candidates[0]?.id, "strong");
  assert.equal(outscored.backend, "steady");
  assert.equal(
    outscored.reason,
    "Chosen on jev's probabilities and the scores together; jev was only 60% confident in weak",
  );
});

test("a choice made on scores alone isn't called the top score when that one is low on quota", async () => {
  const decision = await routeSurePick("strong", {
    used: 81,
    size: 3,
    steady: 1,
    priority: "quality",
  });
  assert.equal(decision.candidates[0]?.id, "strong");
  assert.equal(decision.backend, "steady");
  assert.equal(
    decision.reason,
    "Best score for code among backends with enough quota for a large task; " +
      "jev picked a backend running low on quota for a large task",
  );
});

test("subscription models are ranked and described by their list price", async () => {
  const backends = [
    makeBackend({ id: "heavy", model: "vendor/heavy-1", skills: { code: 9 }, speed: 4 }),
    makeBackend({ id: "light", model: "vendor/light-1", skills: { code: 9 }, speed: 4 }),
    makeBackend({ id: "jev", adapter: "decisions", trust: "low", skills: {} }),
  ];
  const prices = new PriceList({
    fetch: async () =>
      Response.json({
        data: [
          { id: "vendor/heavy-1", pricing: { prompt: "0.00001", completion: "0.00005" } },
          { id: "vendor/light-1", pricing: { prompt: "0.000002", completion: "0.00001" } },
        ],
      }),
  });
  const { engine, calls } = setup(
    makeConfig(backends, undefined, ["jev"]),
    { jev: fails(new BackendError("unavailable", "down")) },
    undefined,
    undefined,
    prices,
  );
  const decision = await engine.route(ask("Fix this bug"));
  assert.equal(decision.candidates[0]?.id, "light");
  assert.deepEqual(decision.candidates[1]?.listPrice, { input: 10, output: 50 });
  const options = (calls[0]?.input.decision?.questions as Record<string, { criteria: object }>)
    .backend?.criteria as Record<string, { cost: string }>;
  assert.match(options.heavy?.cost ?? "", /\$10 in \/ \$50 out per million tokens/);
});

test("an unknown pick from the decision model falls back to the top score", async () => {
  const backends = [...twoBackends(), makeBackend({ id: "router", skills: { chat: 1 } })];
  const { engine } = setup(makeConfig(backends, undefined, ["router"]), {
    router: replies('{"task":"code","complexity":2,"backend":"made-up","reason":"x"}'),
    best: replies("from best"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(eventOf(events, "decision")?.decision.backend, "best");
  assert.equal(outputOf(events), "from best");
});

test("a failing decision model does not block the prompt", async () => {
  const backends = [...twoBackends(), makeBackend({ id: "router", skills: { chat: 1 } })];
  const { engine } = setup(makeConfig(backends, undefined, ["router"]), {
    router: fails(new BackendError("unavailable", "down")),
    best: replies("ok"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(eventOf(events, "decision")?.decision.decidedBy, "heuristic");
  assert.equal(outputOf(events), "ok");
});

test("a rate limit fails over and pauses that account", async () => {
  const accounts = [makeAccount("a"), makeAccount("b")];
  const backends = [
    makeBackend({ id: "best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "next", account: "b", skills: { code: 6 } }),
  ];
  const { engine, ledger } = setup(makeConfig(backends, accounts), {
    best: fails(new BackendError("rate_limit", "slow down", 60_000)),
    next: replies("rescued"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(eventOf(events, "fallback")?.from, "best");
  assert.equal(outputOf(events), "rescued");
  assert.equal(ledger.headroom(accounts[0]!, NOW).cooldownUntil, NOW + 60_000);

  const again = await engine.route(ask("Fix this bug"));
  assert.equal(again.backend, "next");
  assert.ok(again.excluded.some((entry) => entry.id === "best"));
});

test("a limit on the top account moves the chat to another account, not its paused models", async () => {
  const accounts = [makeAccount("agy"), makeAccount("other")];
  const backends = [
    ...[10, 9, 8, 7].map((skill) =>
      makeBackend({ id: `agy-${skill}`, account: "agy", skills: { code: skill } }),
    ),
    makeBackend({ id: "other", account: "other", skills: { code: 5 } }),
  ];
  const { engine, calls } = setup(makeConfig(backends, accounts), {
    "agy-10": fails(new BackendError("rate_limit", "Individual quota reached")),
    other: replies("rescued"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(eventOf(events, "decision")?.decision.fallbacks[0], "other");
  assert.equal(outputOf(events), "rescued");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["agy-10", "other"],
  );
});

test("after a failure, other accounts are tried before the same account's other models", async () => {
  const accounts = [makeAccount("a"), makeAccount("b")];
  const backends = [
    makeBackend({ id: "a-best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "a-next", account: "a", skills: { code: 9 } }),
    makeBackend({ id: "b-only", account: "b", skills: { code: 5 } }),
  ];
  const { engine, calls } = setup(makeConfig(backends, accounts), {
    "a-best": fails(new BackendError("unavailable", "agy exited with 1: crashed")),
    "b-only": replies("from b"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(outputOf(events), "from b");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["a-best", "b-only"],
  );
  assert.deepEqual(
    events.filter((event) => event.type === "attempt").map((event) => event.attempt),
    [1, 2],
  );
});

test("limits never use up the fallback budget, so the chat goes on while a backend is left", async () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const accounts = ids.map((id) => makeAccount(id));
  const backends = ids.map((id, index) =>
    makeBackend({ id, account: id, skills: { code: 10 - index } }),
  );
  const scripts: Record<string, Script> = Object.fromEntries(
    ids.map((id) => [id, fails(new BackendError("rate_limit", `${id} is out of quota`))]),
  );
  scripts.f = replies("from f");
  const { engine, calls } = setup(makeConfig(backends, accounts), scripts);
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(outputOf(events), "from f");
  assert.equal(calls.length, 6);
});

test("other failures still stop after the configured number of fallbacks", async () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const accounts = ids.map((id) => makeAccount(id));
  const backends = ids.map((id, index) =>
    makeBackend({ id, account: id, skills: { code: 10 - index } }),
  );
  const scripts: Record<string, Script> = Object.fromEntries(
    ids.map((id) => [id, fails(new BackendError("unavailable", `${id} crashed`))]),
  );
  const { engine, calls } = setup(makeConfig(backends, accounts), scripts);
  const events = await collect(engine, ask("Fix this bug"));
  // One try plus maxFallbacks (3).
  assert.equal(calls.length, 4);
  assert.equal(
    eventOf(events, "error")?.message,
    "All backends failed:\n- a: a crashed\n- b: b crashed\n- c: c crashed\n- d: d crashed",
  );
});

/** Backends A, B, C… on accounts of their own, failing as given, in that order of preference. */
function failingBackends(failures: BackendError[]) {
  const ids = failures.map((_, index) => String.fromCharCode(97 + index));
  const accounts = ids.map((id) => makeAccount(id));
  const backends = ids.map((id, index) =>
    makeBackend({
      id,
      label: `Model ${id.toUpperCase()}`,
      account: id,
      skills: { code: 30 - index },
    }),
  );
  const scripts: Record<string, Script> = Object.fromEntries(
    ids.map((id, index) => [id, fails(failures[index]!)]),
  );
  return setup(makeConfig(backends, accounts), scripts);
}

test("when every backend fails, the error names each one tried and groups identical failures", async () => {
  const tooLong = () => new BackendError("unavailable", "Prompt is too long");
  const { engine, calls } = failingBackends([
    tooLong(),
    new BackendError("rate_limit", "Out of quota"),
    tooLong(),
    new BackendError("auth", "API key rejected"),
    tooLong(),
  ]);
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(calls.length, 5);
  const error = eventOf(events, "error");
  assert.equal(
    error?.message,
    [
      "All backends failed:",
      "- Model A, Model C and Model E: Prompt is too long",
      "- Model B: Out of quota",
      "- Model D: API key rejected",
    ].join("\n"),
  );
  // The kind is still the last failure's.
  assert.equal(error?.kind, "unavailable");
});

test("when every backend fails the same way, the error says so on one line, in full", async () => {
  const why = "Prompt is too long:\n  212,000 tokens > 200,000 maximum";
  const { engine } = failingBackends([1, 2, 3, 4].map(() => new BackendError("unavailable", why)));
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(
    eventOf(events, "error")?.message,
    `All backends failed. Model A, Model B, Model C and Model D: ${why}`,
  );
});

test("an all-backends-failed error stays short when many backends were tried", async () => {
  const many = Array.from(
    { length: 12 },
    (_, index) =>
      new BackendError(
        "rate_limit",
        index < 6 ? "Quota reached" : `Limit ${index}:\n${"x".repeat(400)}`,
      ),
  );
  const { engine, calls } = failingBackends(many);
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(calls.length, 12);
  const lines = (eventOf(events, "error")?.message ?? "").split("\n");
  assert.equal(lines.length, 6);
  assert.equal(lines[0], "All backends failed:");
  // A long group names a few backends and counts the rest.
  assert.equal(lines[1], "- Model A, Model B, Model C and 3 more: Quota reached");
  // Each failure is put on one line and cut short.
  assert.match(lines[2] ?? "", /^- Model G: Limit 6: x+…$/);
  assert.ok((lines[2] ?? "").length <= 320);
  // Past a few failures, the rest are counted.
  assert.equal(lines[5], "- 3 more backends failed in other ways");
});

test("on a per-model account, a limit pauses only the model that hit it, until its reset", async () => {
  const accounts = [makeAccount("agy", { limitScope: "model" }), makeAccount("other")];
  const backends = [
    makeBackend({ id: "flash", account: "agy", skills: { code: 10 } }),
    makeBackend({ id: "opus", account: "agy", skills: { code: 9 } }),
    makeBackend({ id: "other", account: "other", skills: { code: 5 } }),
  ];
  const resetMs = 2 * 3_600_000;
  const { engine, ledger } = setup(makeConfig(backends, accounts), {
    flash: fails(new BackendError("rate_limit", "Individual quota reached", resetMs)),
    opus: replies("from opus"),
    other: replies("from other"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(eventOf(events, "fallback")?.from, "flash");
  assert.equal(ledger.headroom(accounts[0]!, NOW).cooldownUntil, null);
  assert.equal(ledger.modelCooldown("flash", NOW)?.until, NOW + resetMs);

  const again = await engine.route(ask("Fix this bug"));
  assert.equal(again.backend, "opus");
  assert.equal(
    again.excluded.find((entry) => entry.id === "flash")?.reason,
    "Provider limit reached",
  );
  const flash = engine.status().backends.find((backend) => backend.id === "flash");
  assert.equal(flash?.available, true);
  assert.equal(flash?.ready, false);
  assert.equal(flash?.pausedUntil, NOW + resetMs);

  // Resuming the account clears its models' pauses too.
  engine.setCooldown("agy", null);
  assert.equal((await engine.route(ask("Fix this bug"))).backend, "flash");
});

/** One backend whose calls fail in turn. Each call waits until its `release` is called. */
function overlappingFailures(failures: BackendError[], limitScope: "account" | "model") {
  const account = makeAccount("a", { limitScope });
  const release: (() => void)[] = [];
  const gates = failures.map(() => new Promise<void>((resolve) => release.push(resolve)));
  let call = 0;
  const made = setup(makeConfig([makeBackend({ id: "best", account: "a" })], [account]), {
    // eslint-disable-next-line require-yield
    best: async function* () {
      const index = call++;
      await gates[index];
      throw failures[index]!;
    },
  });
  const runs = failures.map(() => collect(made.engine, ask("Fix this bug")));
  const fail = async (index: number) => {
    release[index]!();
    await runs[index];
  };
  return { ...made, account, fail };
}

const HOUR = 3_600_000;

test("a failure leaves your own longer pause as it is", async () => {
  for (const failure of [
    new BackendError("rate_limit", "slow down"),
    new BackendError("auth", "key rejected"),
  ]) {
    const { engine, ledger, account, fail } = overlappingFailures([failure], "account");
    // Let the run reach the backend before the account is paused.
    await new Promise((resolve) => setImmediate(resolve));
    engine.setCooldown("a", 24 * 60);
    await fail(0);
    const paused = ledger.headroom(account, NOW);
    assert.equal(paused.cooldownUntil, NOW + 24 * HOUR, failure.kind);
    assert.equal(paused.cooldownReason, "Paused by you", failure.kind);
  }
});

test("overlapping failures keep the pause that ends last, and your own replaces it", async () => {
  const { engine, ledger, account, fail } = overlappingFailures(
    [
      new BackendError("auth", "key rejected"),
      new BackendError("rate_limit", "used up", 5 * HOUR),
      new BackendError("rate_limit", "slow down"),
    ],
    "account",
  );
  await new Promise((resolve) => setImmediate(resolve));
  await fail(0);
  assert.equal(ledger.headroom(account, NOW).cooldownUntil, NOW + HOUR);
  await fail(1);
  assert.equal(ledger.headroom(account, NOW).cooldownUntil, NOW + 5 * HOUR);
  assert.equal(ledger.headroom(account, NOW).cooldownReason, "Provider limit reached");
  await fail(2);
  assert.equal(ledger.headroom(account, NOW).cooldownUntil, NOW + 5 * HOUR);

  engine.setCooldown("a", 5);
  const paused = ledger.headroom(account, NOW);
  assert.equal(paused.cooldownUntil, NOW + 5 * 60_000);
  assert.equal(paused.cooldownReason, "Paused by you");
});

test("on a per-model account, a later failure doesn't shorten the model's pause", async () => {
  for (const message of [
    "slow down",
    "You've hit your usage limit for best. Switch to another model now.",
  ]) {
    const { ledger, account, fail } = overlappingFailures(
      [
        new BackendError("rate_limit", "used up", 5 * HOUR),
        new BackendError("rate_limit", message),
        new BackendError("rate_limit", "used up", 6 * HOUR),
      ],
      "model",
    );
    await new Promise((resolve) => setImmediate(resolve));
    await fail(0);
    await fail(1);
    assert.deepEqual(
      ledger.modelCooldown("best", NOW),
      { until: NOW + 5 * HOUR, reason: "Provider limit reached" },
      message,
    );
    await fail(2);
    assert.equal(ledger.modelCooldown("best", NOW)?.until, NOW + 6 * HOUR, message);
    assert.equal(ledger.headroom(account, NOW).cooldownUntil, null, message);
  }
});

test("resuming one paused model leaves the account's other pauses alone", async () => {
  const accounts = [makeAccount("agy", { limitScope: "model" })];
  const backends = [
    makeBackend({ id: "flash", account: "agy", skills: { code: 10 } }),
    makeBackend({ id: "opus", account: "agy", skills: { code: 9 } }),
  ];
  const { engine, ledger } = setup(makeConfig(backends, accounts), {});
  ledger.setModelCooldown("flash", NOW + 60_000, "Provider limit reached");
  ledger.setModelCooldown("opus", NOW + 60_000, "Provider limit reached");

  engine.resumeBackend("flash");
  const [flash, opus] = engine.status().backends;
  assert.equal(flash?.ready, true);
  assert.equal(flash?.pausedUntil, null);
  assert.equal(opus?.ready, false);
  assert.equal(opus?.pausedUntil, NOW + 60_000);
  assert.equal((await engine.route(ask("Fix this bug"))).backend, "flash");
});

test("resuming a model does not lift a pause of its whole account", () => {
  const { engine, ledger } = setup(
    makeConfig([makeBackend({ id: "flash", account: "agy" })], [makeAccount("agy")]),
    {},
  );
  ledger.setModelCooldown("flash", NOW + 60_000, "Provider limit reached");
  engine.setCooldown("agy", 60);
  engine.resumeBackend("flash");
  assert.equal(engine.status().backends[0]?.reason, "Paused by you");
});

test("an exhausted account is not routed to", async () => {
  const accounts = [
    makeAccount("a", { limits: [{ window: "day", requests: 1 }] }),
    makeAccount("b"),
  ];
  const backends = [
    makeBackend({ id: "best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "next", account: "b", skills: { code: 6 } }),
  ];
  const { engine, ledger } = setup(makeConfig(backends, accounts), {});
  ledger.record({
    ts: NOW,
    account: "a",
    backend: "best",
    task: "code",
    status: "ok",
    inputTokens: 1,
    outputTokens: 1,
    usd: 0,
    weight: 1,
    latencyMs: 1,
    estimated: false,
  });
  const decision = await engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "next");
  assert.equal(
    decision.excluded.find((entry) => entry.id === "best")?.reason,
    "Usage limit reached",
  );
});

test("prompts with secrets never reach low-trust backends", async () => {
  const backends = [
    makeBackend({ id: "cheap", trust: "low", skills: { code: 10 } }),
    makeBackend({ id: "safe", skills: { code: 5 } }),
    makeBackend({ id: "low-router", trust: "low", skills: { chat: 1 } }),
  ];
  const { engine, calls } = setup(makeConfig(backends, undefined, ["low-router"]), {
    safe: fails(new BackendError("unavailable", "down")),
  });
  const events = await collect(engine, ask("Why does sk-abcdefghijklmnopqrstuvwx fail in code?"));
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["safe"],
  );
  assert.equal(eventOf(events, "decision")?.decision.private, true);
  assert.equal(eventOf(events, "error")?.kind, "unavailable");
});

test("a refusal is shown instead of being retried elsewhere", async () => {
  const { engine, calls } = setup(makeConfig(twoBackends()), {
    best: fails(new BackendError("refused", "declined")),
    next: replies("should not run"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(eventOf(events, "error")?.kind, "refused");
  assert.equal(calls.length, 1);
});

test("a failure after partial output is not spliced with another model", async () => {
  const partial: Script = async function* () {
    yield { type: "text", text: "half an ans" };
    throw new BackendError("unavailable", "dropped");
  };
  const { engine, calls } = setup(makeConfig(twoBackends()), {
    best: partial,
    next: replies("other model"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(outputOf(events), "half an ans");
  assert.equal(eventOf(events, "error")?.kind, "unavailable");
  assert.equal(calls.length, 1);
});

test("a reply cut off by a limit starts over on the next model, which answers in full", async () => {
  const partial: Script = async function* () {
    yield { type: "text", text: "half an ans" };
    throw new BackendError("rate_limit", "usage limit reached");
  };
  const backends = [
    makeBackend({ id: "best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "next", account: "b", skills: { code: 6 } }),
  ];
  const { engine, calls } = setup(makeConfig(backends, [makeAccount("a"), makeAccount("b")]), {
    best: partial,
    next: replies("whole answer"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  const fallback = eventOf(events, "fallback");
  assert.equal(fallback?.from, "best");
  assert.equal(fallback?.restart, true);
  // Everything after the restart is the new model's answer alone.
  const after = events.slice(events.indexOf(fallback as RunEvent));
  assert.equal(outputOf(after), "whole answer");
  assert.equal(eventOf(events, "done")?.backend, "next");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["best", "next"],
  );
});

test("a fallback before any reply needs no restart", async () => {
  const backends = [
    makeBackend({ id: "best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "next", account: "b", skills: { code: 6 } }),
  ];
  const { engine } = setup(makeConfig(backends, [makeAccount("a"), makeAccount("b")]), {
    best: fails(new BackendError("rate_limit", "slow down")),
    next: replies("rescued"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(eventOf(events, "fallback")?.restart, undefined);
});

test("a manual model choice skips the decision model and stops on failures other than a limit", async () => {
  const backends = [...twoBackends(), makeBackend({ id: "router", skills: { chat: 1 } })];
  const { engine, calls } = setup(makeConfig(backends, undefined, ["router"]), {
    next: fails(new BackendError("unavailable", "down")),
  });
  const events = await collect(engine, ask("Fix this bug", { backend: "next" }));
  assert.equal(eventOf(events, "decision")?.decision.decidedBy, "manual");
  assert.equal(eventOf(events, "fallback"), undefined);
  assert.equal(eventOf(events, "error")?.kind, "unavailable");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["next"],
  );
});

test("a model you pick that hits its limit hands the prompt to the next ranked model", async () => {
  const accounts = [makeAccount("a"), makeAccount("b")];
  const backends = [
    makeBackend({ id: "best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "picked", account: "b", skills: { code: 6 } }),
  ];
  const { engine, calls } = setup(makeConfig(backends, accounts), {
    picked: fails(new BackendError("rate_limit", "usage limit reached")),
    best: replies("from best"),
  });
  const events = await collect(engine, ask("Fix this bug", { backend: "picked" }));
  const decision = eventOf(events, "decision")?.decision;
  assert.equal(decision?.decidedBy, "manual");
  assert.deepEqual(decision?.fallbacks, ["best"]);
  assert.equal(eventOf(events, "fallback")?.from, "picked");
  assert.equal(outputOf(events), "from best");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["picked", "best"],
  );
});

test("a rerun runs alone, even when its model hits a limit", async () => {
  const accounts = [makeAccount("a"), makeAccount("b")];
  const backends = [
    makeBackend({ id: "best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "picked", account: "b", skills: { code: 6 } }),
  ];
  const { engine, calls } = setup(makeConfig(backends, accounts), {
    picked: fails(new BackendError("rate_limit", "usage limit reached")),
    best: replies("from best"),
  });
  const events = await collect(engine, {
    ...ask("Fix this bug", { backend: "picked" }),
    alone: true,
  });
  assert.deepEqual(eventOf(events, "decision")?.decision.fallbacks, []);
  assert.equal(eventOf(events, "error")?.kind, "rate_limit");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["picked"],
  );
});

test("attachments only route to backends that can read them", async () => {
  const backends = [
    makeBackend({ id: "text", skills: { chat: 10 } }),
    makeBackend({ id: "eyes", skills: { chat: 5, vision: 8 } }),
  ];
  const { engine } = setup(makeConfig(backends), {});
  const decision = await engine.route({
    messages: [{ role: "user", content: "hello" }],
    attachments: [{ name: "a.png", mime: "image/png", data: "AA==" }],
  });
  assert.equal(decision.backend, "eyes");
});

test("Codex gets images it can read, and any other file ends up with a backend that reads it", async () => {
  // The real CLI adapter decides what Codex can read; a fake CLI answers in Codex's JSON.
  const answer = JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "from codex" },
  });
  const spawnFn = ((_command, _args, options) =>
    spawn(process.execPath, ["-e", `console.log(${JSON.stringify(answer)})`], options)) as SpawnFn;
  const codex = makeBackend({ id: "codex", adapter: "codex", skills: { chat: 10, vision: 9 } });
  const api = makeBackend({
    id: "api",
    account: "api",
    skills: { chat: 5, vision: 6, document: 6 },
  });
  const send = async (name: string, mime: string) => {
    const { engine, calls } = setup(
      makeConfig([codex, api], [makeAccount("main"), makeAccount("api")]),
      {
        codex: (input) => createCliAdapter(spawnFn)(codex, input),
        api: replies("from api"),
      },
    );
    const events = await collect(engine, {
      messages: [{ role: "user", content: "what is this?" }],
      attachments: [{ name, mime, data: "AA==" }],
    });
    return { tried: calls.map((call) => call.backend), output: outputOf(events) };
  };
  assert.deepEqual(await send("a.png", "image/png"), { tried: ["codex"], output: "from codex" });
  assert.deepEqual(await send("a.heic", "image/heic"), {
    tried: ["codex", "api"],
    output: "from api",
  });
  assert.deepEqual(await send("a.pdf", "application/pdf"), { tried: ["api"], output: "from api" });
});

test("a slash prompt from MCP is injected before routing", async () => {
  const mcp = {
    expand: async (text: string) =>
      text.startsWith("/review")
        ? { text: "Review this code", name: "review", template: "Review this code", request: "" }
        : null,
    status: () => [],
  } as unknown as McpHub;
  const { engine, calls } = setup(makeConfig(twoBackends()), { best: replies("done") }, mcp);
  const events = await collect(engine, ask("/review focus=security"));
  assert.equal(eventOf(events, "injected")?.text, "Review this code");
  assert.equal(calls[0]?.input.messages.at(-1)?.content, "Review this code");
});

test("a library prompt asked for in words is injected before routing", async () => {
  const mcp = {
    expand: async (text: string) =>
      text.startsWith("Load the review prompt")
        ? {
            text: "Review this code\n\nCheck auth.ts",
            name: "review",
            template: "Review this code",
            request: "Check auth.ts",
          }
        : null,
    status: () => [],
  } as unknown as McpHub;
  const { engine, calls } = setup(makeConfig(twoBackends()), { best: replies("done") }, mcp);
  const events = await collect(engine, ask("Load the review prompt. Check auth.ts"));
  assert.equal(eventOf(events, "injected")?.text, "Review this code\n\nCheck auth.ts");
  assert.equal(calls[0]?.input.messages.at(-1)?.content, "Review this code\n\nCheck auth.ts");
});

test("Stop while a library prompt is read cancels the run, but a failed read is an error", async () => {
  const stop = new AbortController();
  const mcp = {
    expand: async (text: string) => {
      if (text.startsWith("/stopped")) stop.abort();
      throw new Error("The server didn't answer");
    },
    status: () => [],
  } as unknown as McpHub;
  const { engine, calls } = setup(makeConfig(twoBackends()), { best: replies("done") }, mcp);
  assert.deepEqual(await collect(engine, ask("/review")), [
    { type: "error", message: "The server didn't answer" },
  ]);
  const events: RunEvent[] = [];
  for await (const event of engine.run(ask("/stopped"), stop.signal)) events.push(event);
  assert.deepEqual(events, [{ type: "error", message: "Cancelled", kind: "cancelled" }]);
  assert.equal(calls.length, 0);
});

/** Backends plus a decision model that fails, so its calls show what it was sent. */
function withJev() {
  const backends = [
    ...twoBackends(),
    makeBackend({ id: "jev", adapter: "decisions", trust: "low", skills: {} }),
  ];
  return makeConfig(backends, undefined, ["jev"]);
}
const sentState = (calls: { backend: string; input: { decision?: { state: unknown } } }[]) =>
  calls.find((call) => call.backend === "jev")?.input.decision?.state as Record<string, unknown>;

test("the decision model reads a slash prompt's library text apart from your words", async () => {
  const template = `Review deeply. ${"checklist ".repeat(800)}`;
  const mcp = {
    expand: async () => ({
      text: `${template}\n\nPort billing to the new API`,
      name: "deep-review",
      template,
      request: "Port billing to the new API",
    }),
    status: () => [],
  } as unknown as McpHub;
  const { engine, calls } = setup(
    withJev(),
    { jev: fails(new BackendError("unavailable", "x")) },
    mcp,
  );
  await engine.route({
    messages: [
      { role: "user", content: "We're migrating payments" },
      { role: "assistant", content: "Here's a plan" },
      { role: "user", content: "/deep-review Port billing to the new API" },
    ],
  });
  const state = sentState(calls);
  assert.equal(state.request, "Port billing to the new API");
  assert.equal((state.libraryPrompt as { name: string }).name, "deep-review");
  assert.equal(
    state.earlierConversation,
    "User: We're migrating payments\nAssistant: Here's a plan",
  );
});

test("a library prompt from the picker is told apart only while it is unchanged", async () => {
  const library = { name: "deep-review", text: "Review deeply." };
  const { engine, calls } = setup(withJev(), { jev: fails(new BackendError("unavailable", "x")) });
  await engine.route(ask("Check auth.ts\n\nReview deeply.", { library }));
  let state = sentState(calls);
  assert.equal(state.request, "Check auth.ts");
  assert.deepEqual(state.libraryPrompt, library);
  assert.equal(state.earlierConversation, undefined);

  calls.length = 0;
  await engine.route(ask("Check auth.ts\n\nReview it deeply.", { library }));
  state = sentState(calls);
  assert.equal(state.request, "Check auth.ts\n\nReview it deeply.");
  assert.equal(state.libraryPrompt, undefined);

  await assert.rejects(engine.route(ask("hi", { library: { name: "x" } as never })), RequestError);
});

/** Fixed instructions long and hard-sounding enough to size any prompt that holds them as 3. */
const FRAME = `How to work: never refactor or migrate production code you weren't asked to. ${"Run the checks. ".repeat(150)}`;

test("fixed instructions framing a request are left out of its size and the decision model's request", async () => {
  const frame = { name: "Autopilot's build instructions", text: FRAME };
  const request = "Goal:\n\nFix the typo in the README.";
  const { engine } = setup(makeConfig(twoBackends()), {});
  const sized = await engine.route(ask(`${FRAME}\n\n${request}`, { frame }));
  assert.equal(sized.complexity, 1);
  assert.equal(sized.task, "chat");

  // Changed on the way, it no longer frames anything, so it counts.
  const edited = FRAME.replace("never", "don't");
  const changed = await engine.route(ask(`${edited}\n\n${request}`, { frame }));
  assert.equal(changed.complexity, 3);

  const jev = setup(withJev(), { jev: fails(new BackendError("unavailable", "x")) });
  await jev.engine.route(ask(`${FRAME}\n\n${request}`, { frame }));
  const state = sentState(jev.calls);
  assert.equal(state.request, request);
  assert.equal(state.libraryPrompt, undefined);

  await assert.rejects(engine.route(ask("hi", { frame: { name: "x" } as never })), RequestError);
});

test("an effort's reason is sent with each attempt, saying when the model took a nearer level", async () => {
  const backends = [
    makeBackend({ id: "best", skills: { chat: 9 }, efforts: ["low", "medium", "high"] }),
  ];
  const { engine } = setup(makeConfig(backends), { best: replies("done") });
  let events = await collect(
    engine,
    ask("hello", { effort: "medium", effortReason: "goal sized medium" }),
  );
  let attempt = eventOf(events, "attempt");
  assert.equal(attempt?.effort, "medium");
  assert.equal(attempt?.effortReason, "goal sized medium");

  events = await collect(engine, ask("hello", { effort: "xhigh", effortReason: "raised" }));
  attempt = eventOf(events, "attempt");
  assert.equal(attempt?.effort, "high");
  assert.equal(attempt?.effortReason, "raised; high is the nearest level best takes");

  events = await collect(engine, ask("hello"));
  assert.equal(eventOf(events, "attempt")?.effortReason, undefined);

  await assert.rejects(engine.route(ask("hi", { effortReason: 3 as never })), RequestError);
});

test("usage is recorded with token cost", async () => {
  const backend = makeBackend({
    id: "paid",
    skills: { chat: 8 },
    price: { input: 1, output: 2 },
  });
  const script: Script = async function* () {
    yield { type: "text", text: "hi" };
    yield { type: "usage", inputTokens: 1_000_000, outputTokens: 1_000_000 };
  };
  const { engine, ledger } = setup(makeConfig([backend]), { paid: script });
  const events = await collect(engine, ask("hello"));
  assert.equal(eventOf(events, "done")?.usd, 3);
  assert.equal(ledger.recent(1)[0]?.usd, 3);
  assert.equal(ledger.recent(1)[0]?.estimated, false);
});

test("a call above the long-context size costs the long-context rates for all its tokens", async () => {
  const costOf = async (inputTokens: number, overrides: Partial<RoutedBackend> = {}) => {
    const backend = makeBackend({
      id: "paid",
      skills: { chat: 8 },
      price: { input: 8, output: 40 },
      longContextPrice: { above: 272_000, input: 16, output: 60 },
      ...overrides,
    });
    const { engine, ledger } = setup(makeConfig([backend]), {
      paid: async function* () {
        yield { type: "text", text: "hi" };
        yield { type: "usage", inputTokens, outputTokens: 100_000 };
      },
    });
    const events = await collect(engine, ask("hello"));
    assert.equal(ledger.recent(1)[0]?.usd, eventOf(events, "done")?.usd);
    return eventOf(events, "done")?.usd;
  };
  // Up to and including the size: 0.272 × $8 + 0.1 × $40.
  assert.equal(await costOf(272_000), 6.176);
  // One token more, and every token costs more: 0.272001 × $16 + 0.1 × $60.
  assert.equal(await costOf(272_001), 10.352016);
  // With no long-context price, the one price holds at any size.
  assert.equal(await costOf(1_000_000, { longContextPrice: undefined }), 12);
});

test("cached input costs the cached-input price, and the full price when none is stated", async () => {
  const costOf = async (
    inputTokens: number,
    cachedInputTokens: number | undefined,
    overrides: Partial<RoutedBackend> = {},
  ) => {
    const backend = makeBackend({
      id: "paid",
      skills: { chat: 8 },
      price: { input: 8, output: 40 },
      cachedInputPrice: 0.5,
      longContextPrice: { above: 272_000, input: 16, cachedInput: 1, output: 60 },
      ...overrides,
    });
    const { engine, ledger } = setup(makeConfig([backend]), {
      paid: async function* () {
        yield { type: "text", text: "hi" };
        yield { type: "usage", inputTokens, cachedInputTokens, outputTokens: 100_000 };
      },
    });
    const events = await collect(engine, ask("hello"));
    assert.equal(ledger.recent(1)[0]?.usd, eventOf(events, "done")?.usd);
    return eventOf(events, "done")?.usd;
  };
  // Cached tokens are part of the input: 0.05 × $8 + 0.2 × $0.50 + 0.1 × $40.
  assert.equal(await costOf(250_000, 200_000), 4.5);
  // They count toward the long-context size too: 0.1 × $16 + 0.2 × $1 + 0.1 × $60.
  assert.equal(await costOf(300_000, 200_000), 7.8);
  // None reported, so all of it is at the full price: 0.25 × $8 + 0.1 × $40.
  assert.equal(await costOf(250_000, undefined), 6);
  // No cached price stated for that size: every token costs what it did.
  assert.equal(await costOf(250_000, 200_000, { cachedInputPrice: undefined }), 6);
  const longContextPrice = { above: 272_000, input: 16, output: 60 };
  assert.equal(await costOf(300_000, 200_000, { longContextPrice }), 10.8);
  // A provider whose cached count is more than its input is charged for the input alone.
  assert.equal(await costOf(250_000, 300_000), 4.125);
});

test("cache writes cost the cache-write price, and no input token is charged twice", async () => {
  const costOf = async (
    inputTokens: number,
    cachedInputTokens: number | undefined,
    cacheWriteTokens: number | undefined,
    overrides: Partial<RoutedBackend> = {},
  ) => {
    const backend = makeBackend({
      id: "paid",
      skills: { chat: 8 },
      price: { input: 8, output: 40 },
      cachedInputPrice: 0.5,
      cacheWritePrice: 10,
      longContextPrice: { above: 272_000, input: 16, cachedInput: 1, cacheWrite: 20, output: 60 },
      ...overrides,
    });
    const { engine, ledger } = setup(makeConfig([backend]), {
      paid: async function* () {
        yield { type: "text", text: "hi" };
        yield {
          type: "usage",
          inputTokens,
          cachedInputTokens,
          cacheWriteTokens,
          outputTokens: 100_000,
        };
      },
    });
    const events = await collect(engine, ask("hello"));
    assert.equal(ledger.recent(1)[0]?.usd, eventOf(events, "done")?.usd);
    return eventOf(events, "done")?.usd;
  };
  // Written tokens are part of the input: 0.05 × $8 + 0.1 × $0.50 + 0.1 × $10 + 0.1 × $40.
  assert.equal(await costOf(250_000, 100_000, 100_000), 5.45);
  // At the long rates: 0.1 × $16 + 0.1 × $1 + 0.1 × $20 + 0.1 × $60.
  assert.equal(await costOf(300_000, 100_000, 100_000), 9.7);
  // None reported written: 0.15 × $8 + 0.1 × $0.50 + 0.1 × $40.
  assert.equal(await costOf(250_000, 100_000, undefined), 5.25);

  // No write price stated for that size: written tokens cost the same as the rest.
  const unstated = { cacheWritePrice: undefined };
  assert.equal(await costOf(250_000, 100_000, 100_000, unstated), 5.25);
  assert.equal(await costOf(250_000, 200_000, 100_000, unstated), 4.5);
  const longContextPrice = { above: 272_000, input: 16, cachedInput: 1, output: 60 };
  assert.equal(await costOf(300_000, 100_000, 100_000, { longContextPrice }), 9.3);
  // Only a write price stated: 0.15 × $8 + 0.1 × $10 + 0.1 × $40.
  assert.equal(await costOf(250_000, 100_000, 100_000, { cachedInputPrice: undefined }), 6.2);

  // Counts that add up to more than the input overlap, and a token in both was written:
  // 0.05 × $0.50 + 0.2 × $10 + 0.1 × $40.
  assert.equal(await costOf(250_000, 200_000, 200_000), 6.025);
  // More written than there was input: 0.25 × $10 + 0.1 × $40.
  assert.equal(await costOf(250_000, 100_000, 300_000), 6.5);
  // Negative counts are none: 0.25 × $8 + 0.1 × $40.
  assert.equal(await costOf(250_000, -100_000, -100_000), 6);
});

test("a run's job and stage and the usage details its CLI reported reach the ledger", async () => {
  const backends = [...twoBackends(), makeBackend({ id: "router", skills: { chat: 1 } })];
  const { engine, ledger } = setup(makeConfig(backends, undefined, ["router"]), {
    router: async function* () {
      yield { type: "text", text: '{"task":"code","complexity":2,"backend":"next","reason":"ok"}' };
      yield { type: "usage", inputTokens: 40, outputTokens: 4 };
    },
    next: async function* () {
      yield { type: "text", text: "done" };
      yield {
        type: "usage",
        inputTokens: 1000,
        cachedInputTokens: 600,
        cacheWriteTokens: 300,
        outputTokens: 50,
        reasoningTokens: 10,
        costUsd: 0.02,
        credits: 1.5,
      };
    },
  });
  const tag = { job: "build:a/b#1:5", stage: "fix round 2" };
  const events = await collect(engine, { ...ask("Fix this bug"), tag });
  assert.equal(eventOf(events, "done")?.estimated, false);
  const [run, router] = ledger.recent(2);
  assert.deepEqual(
    { ...run, ts: 0, latencyMs: 0 },
    {
      ts: 0,
      account: "main",
      backend: "next",
      task: "code",
      status: "ok",
      inputTokens: 1000,
      cachedInputTokens: 600,
      cacheWriteTokens: 300,
      outputTokens: 50,
      reasoningTokens: 10,
      costUsd: 0.02,
      credits: 1.5,
      usd: 0,
      weight: 1,
      latencyMs: 0,
      estimated: false,
      effort: "no-setting",
      ...tag,
    },
  );
  // Picking the model was part of the same stage.
  assert.equal(router?.backend, "router");
  assert.equal(router?.job, tag.job);
  assert.equal(router?.stage, tag.stage);
});

test("a run with no tag, or a malformed one, records no job", async () => {
  const { engine, ledger } = setup(makeConfig(twoBackends()), { best: replies("hi") });
  await collect(engine, ask("hello"));
  await collect(engine, { ...ask("hello"), tag: { job: 5, stage: "x" } as never });
  await collect(engine, { ...ask("hello"), tag: { job: "j", stage: "s".repeat(500) } });
  for (const call of ledger.recent(3)) assert.equal(call.job, undefined);
  // A run whose model reported nothing stays an estimate.
  assert.equal(ledger.recent(1)[0]?.estimated, true);
});

const PAID = { input: 1, output: 2 };
const stopped = () => new BackendError("cancelled", "Request cancelled");

/** A paid backend with a $20 monthly budget, whose one call runs the script. */
async function paidRun(script: Script, overrides: Partial<RoutedBackend> = {}) {
  const account = makeAccount("main", { kind: "api", limits: [{ window: "month", usd: 20 }] });
  const backend = makeBackend({ id: "paid", skills: { chat: 8 }, price: PAID, ...overrides });
  const made = setup(makeConfig([backend], [account]), { paid: script });
  await collect(made.engine, ask("hello"));
  return {
    ...made,
    call: made.ledger.recent(1)[0],
    spent: made.ledger.headroom(account, NOW).limits[0]?.used,
    gaps: made.engine.status().accounts[0]?.costGaps.month,
  };
}

test("a cancelled call is priced from the usage its provider had reported", async () => {
  const { call, spent, gaps, engine } = await paidRun(async function* () {
    yield { type: "usage", inputTokens: 1_000_000, outputTokens: 500_000 };
    throw stopped();
  });
  assert.equal(call?.usd, 2);
  assert.equal(call?.inputTokens, 1_000_000);
  assert.equal(call?.estimated, false);
  assert.equal(spent, 2, "it counts against the budget");
  // What the model did after that report is not in the price, so the amount is a floor.
  assert.deepEqual(gaps, { unknown: 0, partial: 1 });
  assert.equal(engine.status().recent[0]?.usageUnknown, false);
});

test("a cancelled or timed-out call with no usage reported has unknown cost, not $0", async () => {
  for (const kind of ["cancelled", "timeout"] as const) {
    const { call, spent, gaps, engine } = await paidRun(fails(new BackendError(kind, "Stopped")));
    assert.equal(call?.status, kind);
    assert.equal(spent, 0);
    assert.deepEqual(gaps, { unknown: 1, partial: 0 }, kind);
    assert.equal(engine.status().recent[0]?.usageUnknown, true, kind);
  }
});

test("a reply cut off with no usage reported has unknown cost, not one guessed from its text", async () => {
  const { call, spent, gaps } = await paidRun(async function* () {
    yield { type: "text", text: "Half an ans" };
    throw stopped();
  });
  assert.equal(call?.status, "partial");
  assert.equal(call?.outputTokens, 0);
  assert.equal(spent, 0);
  assert.deepEqual(gaps, { unknown: 1, partial: 0 });
});

test("a call that costs nothing has no unknown cost when it is cancelled", async () => {
  const free = await paidRun(fails(stopped()), { price: { input: 0, output: 0 } });
  assert.deepEqual(free.gaps, { unknown: 0, partial: 0 });
  assert.equal(free.engine.status().recent[0]?.usageUnknown, false);
  // An API model its provider lists with no price known may well cost something.
  const account = makeAccount("main", { kind: "api", limits: [{ window: "month", usd: 20 }] });
  const unpriced = makeBackend({ id: "new", skills: {}, fromProvider: true });
  const { engine } = setup(makeConfig([unpriced], [account]), { new: fails(stopped()) });
  await collect(engine, ask("hello", { backend: "new" }));
  assert.equal(engine.status().accounts[0]?.costGaps.month?.unknown, 1);
});

test("a call the provider turned down cost nothing, so its cost is not unknown", async () => {
  for (const kind of ["rate_limit", "auth", "bad_request"] as const) {
    const { gaps } = await paidRun(fails(new BackendError(kind, "No")));
    assert.deepEqual(gaps, { unknown: 0, partial: 0 }, kind);
  }
});

test("a decision call stopped before it was sent is not recorded at all", async () => {
  const backends = [
    makeBackend({ id: "a", skills: { chat: 8 } }),
    makeBackend({ id: "b", skills: { chat: 7 } }),
    makeBackend({ id: "decider", skills: {}, price: PAID }),
  ];
  const { engine, ledger, calls } = setup(
    makeConfig(backends, [makeAccount("main")], ["decider"]),
    { decider: fails(stopped()) },
  );
  await engine.route(ask("hello"), AbortSignal.abort());
  assert.equal(calls.length, 0);
  assert.equal(ledger.recent(1).length, 0);
});

test("unknown costs are counted per account, within each budget's own window", () => {
  const limits = [
    { window: "month" as const, usd: 20 },
    { window: "day" as const, usd: 5 },
  ];
  const accounts = [makeAccount("main", { kind: "api", limits }), makeAccount("other")];
  const { engine, ledger } = setup(
    makeConfig([makeBackend({ id: "p", price: PAID })], accounts),
    {},
  );
  const add = (ts: number, account: string, status: string, estimated = true) =>
    ledger.record({
      ts,
      account,
      backend: "p",
      task: "chat",
      status,
      inputTokens: 0,
      outputTokens: 0,
      usd: 0,
      weight: 1,
      latencyMs: 1,
      estimated,
    });
  add(Date.UTC(2026, 9, 31), "main", "cancelled"); // Last month.
  add(Date.UTC(2026, 10, 2), "main", "cancelled");
  add(Date.UTC(2026, 10, 3), "main", "partial", false);
  add(NOW, "main", "timeout");
  add(NOW, "other", "cancelled");
  // Enough calls since to need more than one read of the ledger.
  for (let i = 0; i < 600; i++) add(NOW, "main", "ok");
  assert.deepEqual(engine.status().accounts[0]?.costGaps, {
    month: { unknown: 2, partial: 1 },
    day: { unknown: 1, partial: 0 },
  });
  assert.deepEqual(engine.status().accounts[1]?.costGaps, {}, "no budget, so nothing to qualify");
});

test("a model the account cannot use is skipped without pausing the account", async () => {
  const { engine, calls } = setup(makeConfig(twoBackends()), {
    best: fails(new BackendError("unavailable", 'Model "x" is not available.')),
    next: replies("rescued"),
  });
  assert.equal(outputOf(await collect(engine, ask("Fix this bug"))), "rescued");
  const decision = await engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "next");
  assert.equal(
    decision.excluded.find((entry) => entry.id === "best")?.reason,
    "Model not available on this account",
  );
  assert.equal(calls.filter((call) => call.backend === "best").length, 1);
});

test("a remote model its provider doesn't have stays skipped for 6 hours", async () => {
  let now = NOW;
  const { adapters, calls } = scriptedAdapters({
    best: fails(new BackendError("unavailable", "HTTP 404: model not found")),
    next: replies("rescued"),
  });
  const engine = new Engine({
    config: makeConfig(twoBackends()),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
    now: () => now,
  });
  const best = () => engine.status().backends.find((backend) => backend.id === "best");
  await collect(engine, ask("Fix this bug"));
  assert.equal(best()?.reason, "Model not available on this account");
  assert.equal(best()?.localModelMissing, false);

  now += 60_000;
  await engine.recheckLocal();
  assert.equal(best()?.ready, false, "a minute and Check again don't bring it back");
  now = NOW + 6 * 60 * 60_000;
  assert.equal(best()?.ready, true);
  assert.equal(calls.filter((call) => call.backend === "best").length, 1);
});

test("a model Codex does not support for the sign-in is skipped on later prompts", async () => {
  const message =
    "codex exited with 1: The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.";
  const { engine, calls } = setup(makeConfig(twoBackends()), {
    best: fails(new BackendError("unavailable", message)),
    next: replies("rescued"),
  });
  assert.equal(outputOf(await collect(engine, ask("Fix this bug"))), "rescued");
  assert.equal(outputOf(await collect(engine, ask("Fix this bug"))), "rescued");
  assert.equal(calls.filter((call) => call.backend === "best").length, 1);
});

/** A Claude API 404 as its SDK words it: the status, then the reply's JSON. */
const claudeNotFound = (message: string) =>
  `404 {"type":"error","error":{"type":"not_found_error","message":"${message}"},"request_id":"req_1"}`;

/** Runs two prompts, the first model failing with `message`, on an account with a third model. */
async function failTwice(message: string) {
  let now = NOW;
  const { adapters, calls } = scriptedAdapters({
    best: fails(new BackendError("unavailable", message)),
    next: replies("rescued"),
  });
  const best = makeBackend({ id: "best", skills: { code: 10 } });
  const engine = new Engine({
    config: makeConfig([
      best,
      { ...best, id: "sibling", skills: { code: 1 } },
      makeBackend({ id: "next", skills: { code: 6 } }),
    ]),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
    now: () => now,
  });
  for (let prompt = 0; prompt < 2; prompt++) {
    assert.equal(outputOf(await collect(engine, ask("Fix this bug"))), "rescued");
  }
  return {
    calls: calls.filter((call) => call.backend === "best").length,
    /** Whether a model can take prompts this long after the failure. */
    ready: (id: string, afterMs = 0) => {
      now = NOW + afterMs;
      return engine.status().backends.find((backend) => backend.id === id)?.ready;
    },
  };
}

const CLAUDE_MODEL_MISSING = {
  "the Claude API": claudeNotFound("model: test-model"),
  "the Claude API over plain HTTP": `HTTP ${claudeNotFound("model: test-model").replace(" ", ": ")}`,
  "Claude Code passing on the API's reply": `claude exited with 1: API Error: ${claudeNotFound("model: test-model")}`,
  "Claude Code":
    "claude exited with 1: There's an issue with the selected model (test-model). It may not exist or you may not have access to it. Run /model to pick a different model.",
};

for (const [source, message] of Object.entries(CLAUDE_MODEL_MISSING)) {
  test(`a model ${source} says doesn't exist is skipped for 6 hours, alone`, async () => {
    const { calls, ready } = await failTwice(message);
    assert.equal(calls, 1);
    assert.equal(ready("best", 6 * 60 * 60_000 - 1), false);
    assert.equal(ready("sibling"), true, "the account's other model carries on");
    assert.equal(ready("best", 6 * 60 * 60_000), true);
  });
}

test("a not_found_error about something other than the model doesn't skip it", async () => {
  for (const detail of ["The requested resource could not be found.", "File not found: file_1"]) {
    const reply = claudeNotFound(detail);
    for (const message of [reply, `HTTP ${reply.replace(" ", ": ")}`]) {
      const { calls, ready } = await failTwice(message);
      assert.equal(calls, 2, message);
      assert.equal(ready("best"), true, message);
    }
  }
});

test("bad requests return a clear error", async () => {
  const { engine } = setup(makeConfig(twoBackends()), {});
  const events = await collect(engine, { messages: [] });
  assert.match(eventOf(events, "error")?.message ?? "", /non-empty/);
  const badEffort = await collect(engine, ask("hello", { effort: "turbo" as Effort }));
  assert.match(eventOf(badEffort, "error")?.message ?? "", /effort must be/);
});

const ALL_EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

test("each backend runs at an effort matched to the prompt, and the effort is reported", async () => {
  const backend = makeBackend({ id: "deep", efforts: ALL_EFFORTS });
  const { engine, calls } = setup(makeConfig([backend]), { deep: replies("ok") });

  const quick = await collect(engine, ask("hi"));
  assert.equal(calls[0]?.input.effort, "low");
  assert.equal(eventOf(quick, "decision")?.decision.effort, "low");
  assert.equal(eventOf(quick, "attempt")?.effort, "low");

  const hard = `Design a distributed, production system architecture ${"in detail ".repeat(20)}`;
  await collect(engine, ask(hard, { priority: "quality" }));
  assert.equal(calls[1]?.input.effort, "xhigh");
});

test("a chosen effort is clamped to what each backend accepts, fallbacks included", async () => {
  const backends = [
    makeBackend({ id: "best", skills: { chat: 10 }, efforts: ALL_EFFORTS }),
    makeBackend({ id: "next", skills: { chat: 6 }, efforts: ["low", "high"] }),
    makeBackend({ id: "plain", skills: { chat: 5 } }),
  ];
  const { engine, calls } = setup(makeConfig(backends), {
    best: fails(new BackendError("unavailable", "down")),
    next: fails(new BackendError("timeout", "slow")),
    plain: replies("ok"),
  });
  const events = await collect(engine, ask("hello", { effort: "max" }));
  assert.equal(outputOf(events), "ok");
  assert.deepEqual(
    calls.map((call) => [call.backend, call.input.effort]),
    [
      ["best", "max"],
      ["next", "high"],
      ["plain", undefined],
    ],
  );
});

test("routing scores each backend at the effort it would run at, your choice included", async () => {
  // Alike but for their levels, with the high-only one listed first, so it wins a tie.
  const backends = [
    makeBackend({ id: "deep", efforts: ["high"] }),
    makeBackend({ id: "light", efforts: ["low", "high"] }),
  ];
  const { engine } = setup(makeConfig(backends), {});
  for (const priority of ["fast", "cheap"] as const) {
    const auto = await engine.route(ask("hi", { priority }));
    assert.equal(auto.backend, "light");
    assert.equal(auto.effort, "low");
    assert.deepEqual(
      auto.candidates.map((candidate) => [candidate.id, candidate.effort]),
      [
        ["light", "low"],
        ["deep", "high"],
      ],
    );
    // Asked for high effort, both run at it, so neither is ahead.
    const chosen = await engine.route(ask("hi", { priority, effort: "high" }));
    assert.equal(chosen.backend, "deep");
    assert.equal(chosen.candidates[0]?.score, chosen.candidates[1]?.score);
  }
});

test("decision models run at their lowest effort", async () => {
  const backends = [
    ...twoBackends(),
    makeBackend({ id: "router", skills: { chat: 1 }, efforts: ["minimal", "low", "high"] }),
  ];
  const { engine, calls } = setup(makeConfig(backends, undefined, ["router"]), {
    router: replies('{"task":"code","complexity":2,"backend":"best","reason":"x"}'),
    best: replies("ok"),
  });
  await collect(engine, ask("Fix this bug"));
  assert.equal(calls[0]?.backend, "router");
  assert.equal(calls[0]?.input.effort, "minimal");
});

test("an effort the provider rejects is retried once at its default, without a pause", async () => {
  const backends = [makeBackend({ id: "best", skills: { chat: 9 }, efforts: ALL_EFFORTS })];
  const picky: Script = async function* (input) {
    if (input.effort === "xhigh") {
      throw new BackendError("bad_request", "reasoning effort 'xhigh' is not supported");
    }
    yield { type: "text", text: "at default" };
  };
  const { engine, calls } = setup(makeConfig(backends), { best: picky });
  const events = await collect(engine, ask("hello", { effort: "xhigh" }));
  assert.equal(outputOf(events), "at default");
  assert.deepEqual(
    calls.map((call) => call.input.effort),
    ["xhigh", undefined],
  );
  assert.equal(engine.status().backends[0]?.ready, true);
  assert.deepEqual(engine.status().backends[0]?.efforts, ALL_EFFORTS);
});

test("an error that names the reasoning_effort field is retried once at the default", async () => {
  const backends = [makeBackend({ id: "best", skills: { chat: 9 }, efforts: ALL_EFFORTS })];
  const picky: Script = async function* (input) {
    if (input.effort === "high") {
      throw new BackendError("bad_request", "reasoning_effort high is not supported");
    }
    yield { type: "text", text: "at default" };
  };
  const { engine, calls } = setup(makeConfig(backends), { best: picky });
  const events = await collect(engine, ask("hello", { effort: "high" }));
  assert.equal(outputOf(events), "at default");
  assert.deepEqual(
    calls.map((call) => call.input.effort),
    ["high", undefined],
  );
});

test("a bad request that doesn't name the effort isn't retried at the default", async () => {
  const backends = [makeBackend({ id: "best", skills: { chat: 9 }, efforts: ALL_EFFORTS })];
  const failing = fails(new BackendError("bad_request", "max_tokens is too large for this model"));
  const { engine, calls } = setup(makeConfig(backends), { best: failing });
  await collect(engine, ask("hello", { effort: "high" }));
  assert.deepEqual(
    calls.map((call) => call.input.effort),
    ["high"],
  );
});

test("recent calls show the effort each ran at, the model's default after a rejected level", async () => {
  const backends = [
    makeBackend({ id: "best", skills: { chat: 9 }, efforts: ALL_EFFORTS }),
    makeBackend({ id: "plain", skills: { chat: 1 } }),
  ];
  const picky: Script = async function* (input) {
    if (input.effort === "xhigh") throw new BackendError("bad_request", "effort not supported");
    yield { type: "text", text: "ok" };
  };
  const { engine } = setup(makeConfig(backends), { best: picky, plain: replies("ok") });
  await collect(engine, ask("hello", { effort: "high" }));
  await collect(engine, ask("hello", { effort: "xhigh" }));
  await collect(engine, ask("hello", { backend: "plain" }));
  const recent = engine.status().recent.map(({ backend, status, effort, effortKnown }) => ({
    backend,
    status,
    effort,
    effortKnown,
  }));
  // Newest first; every call has the same time here, so rows pair up by the order written.
  assert.deepEqual(recent, [
    { backend: "plain", status: "ok", effort: null, effortKnown: true },
    { backend: "best", status: "ok", effort: "default", effortKnown: true },
    { backend: "best", status: "bad_request", effort: "xhigh", effortKnown: true },
    { backend: "best", status: "ok", effort: "high", effortKnown: true },
  ]);
});

test("a call recorded before efforts were kept says its effort isn't known", () => {
  const { engine, ledger } = setup(makeConfig([makeBackend({ id: "best" })]), {});
  ledger.record({
    ts: NOW,
    account: "main",
    backend: "best",
    task: "chat",
    status: "ok",
    inputTokens: 1,
    outputTokens: 1,
    usd: 0,
    weight: 1,
    latencyMs: 1,
    estimated: false,
  });
  const [call] = engine.status().recent;
  assert.equal(call?.effortKnown, false);
  assert.equal(call?.effort, null);
});

const live = (readers: ConstructorParameters<typeof LiveUsage>[0]) =>
  new LiveUsage(readers, { now: () => NOW });
const creditsUsed = (used: number): LimitUsage[] => [
  {
    window: "month",
    metric: "credits",
    used,
    limit: 100,
    remaining: (100 - used) / 100,
    resetsAt: null,
  },
];

test("provider usage replaces limits set in the config", async () => {
  const account = makeAccount("main", {
    liveUsage: { source: "copilot" },
    limits: [{ window: "5h", requests: 10 }],
  });
  const liveUsage = live({ copilot: async () => creditsUsed(30) });
  const { engine } = setup(makeConfig(twoBackends(), [account]), {}, undefined, liveUsage);
  await engine.refreshUsage();
  const [usage] = engine.status().accounts;
  assert.equal(usage?.source, "provider");
  assert.deepEqual(usage?.limits, creditsUsed(30));
  assert.equal(usage?.headroom, 0.7);
  assert.equal(usage?.checkedAt, NOW);
  assert.equal(usage?.liveError, null);
  assert.equal(usage?.liveRetryAt, null);
});

test("the plan the provider reports goes with its usage, and there is none before a read", async () => {
  const account = makeAccount("main", { liveUsage: { source: "codex" } });
  const liveUsage = live({ codex: async () => ({ limits: creditsUsed(30), plan: "pro" }) });
  const { engine } = setup(makeConfig(twoBackends(), [account]), {}, undefined, liveUsage);
  assert.equal(engine.status().accounts[0]?.plan, null);
  await engine.refreshUsage();
  assert.equal(engine.status().accounts[0]?.plan, "pro");
});

test("an account the provider reports exhausted is not routed to or shown as ready", async () => {
  const accounts = [makeAccount("a", { liveUsage: { source: "copilot" } }), makeAccount("b")];
  const backends = [
    makeBackend({ id: "best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "next", account: "b", skills: { code: 6 } }),
  ];
  const liveUsage = live({ copilot: async () => creditsUsed(100) });
  const { engine } = setup(makeConfig(backends, accounts), {}, undefined, liveUsage);
  const decision = await engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "next");
  assert.equal(
    decision.excluded.find((entry) => entry.id === "best")?.reason,
    "Usage limit reached",
  );
  const best = engine.status().backends.find((backend) => backend.id === "best");
  assert.equal(best?.available, true);
  assert.equal(best?.ready, false);
  assert.equal(best?.reason, "Usage limit reached");
});

/** A Codex account whose plan window is the given percent used, with the given credits left. */
/** A provider limit in percent, as the live usage readers report it. */
const percent = (
  window: LimitUsage["window"],
  used: number,
  extra: Partial<LimitUsage> = {},
): LimitUsage => ({
  window,
  metric: "percent",
  used,
  limit: 100,
  remaining: (100 - used) / 100,
  resetsAt: null,
  ...extra,
});

function codexSetup(usedPercent: number, credits: string, decisions: Script = replies("")) {
  const accounts = [
    makeAccount("a", { liveUsage: { source: "codex" } }),
    makeAccount("b"),
    makeAccount("judge"),
  ];
  const backends = [
    makeBackend({ id: "best", account: "a", skills: { code: 10 } }),
    makeBackend({ id: "next", account: "b", skills: { code: 6 } }),
    makeBackend({ id: "decide", account: "judge", skills: { chat: 5 } }),
  ];
  const config = makeConfig(backends, accounts, ["decide"]);
  // A monthly plan window, plus a prepaid credit balance.
  const usage = async (): Promise<LimitUsage[]> => [
    percent("month", usedPercent),
    {
      window: "balance",
      metric: "credits",
      used: 0,
      limit: Number(credits),
      remaining: credits === "0" ? 0 : 1,
      resetsAt: null,
    },
  ];
  return setup(config, { decide: decisions }, undefined, live({ codex: usage }));
}

test("a Codex account at 100% of its plan is not routed to, even with credits left", async () => {
  const { engine } = codexSetup(100, "2447.24");
  const decision = await engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "next");
  assert.equal(
    decision.excluded.find((entry) => entry.id === "best")?.reason,
    "Usage limit reached",
  );
  assert.equal(engine.status().accounts[0]?.headroom, 0);
  assert.equal(engine.status().backends.find((backend) => backend.id === "best")?.ready, false);
});

test("the decision model cannot pick a Codex backend whose plan is used up", async () => {
  const verdict = '{"task":"code","complexity":1,"backend":"best","reason":"strongest coder"}';
  const { engine, calls } = codexSetup(100, "2447.24", replies(verdict));
  const decision = await engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "next");
  const prompt = calls.find((call) => call.backend === "decide")?.input.messages[0]?.content ?? "";
  assert.doesNotMatch(prompt, /- best \|/);
});

test("credits do not count as quota left while a Codex plan window is running low", async () => {
  const { engine } = codexSetup(95, "2447.24");
  await engine.refreshUsage();
  const [codex] = engine.status().accounts;
  assert.equal(codex?.source, "provider");
  assert.equal(codex?.headroom, 0.05);
});

/**
 * A Codex account with two models, the first of which has its own limit at the given percent,
 * and a model on another account.
 */
function codexModelSetup(sparkUsed: number, scripts: Record<string, Script> = {}) {
  const accounts = [makeAccount("codex", { liveUsage: { source: "codex" } }), makeAccount("b")];
  const backends = [
    makeBackend({
      id: "spark",
      label: "Codex · GPT-5.3-Codex-Spark",
      account: "codex",
      model: "gpt-5.3-codex-spark",
      skills: { code: 10 },
    }),
    makeBackend({ id: "luna", account: "codex", model: "gpt-6-luna", skills: { code: 9 } }),
    makeBackend({ id: "other", account: "b", skills: { code: 5 } }),
  ];
  const usage = async (): Promise<LimitUsage[]> => [
    percent("5h", 40),
    percent("5h", sparkUsed, { model: "GPT-5.3-Codex-Spark" }),
  ];
  return setup(makeConfig(backends, accounts), scripts, undefined, live({ codex: usage }));
}

test("a Codex model whose own limit is used up is skipped, and the account's other models are not", async () => {
  const { engine } = codexModelSetup(100);
  const decision = await engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "luna");
  assert.equal(
    decision.excluded.find((entry) => entry.id === "spark")?.reason,
    "Usage limit for GPT-5.3-Codex-Spark reached",
  );
  const status = engine.status();
  assert.equal(status.accounts[0]?.headroom, 0.6);
  assert.equal(status.accounts[0]?.limits.at(-1)?.model, "GPT-5.3-Codex-Spark");
  const ready = Object.fromEntries(status.backends.map((backend) => [backend.id, backend.ready]));
  assert.deepEqual(ready, { spark: false, luna: true, other: true });
});

test("a Codex model running low on its own limit is ranked by what that limit has left", async () => {
  const { engine } = codexModelSetup(90);
  const decision = await engine.route(ask("Fix this bug"));
  const headroom = Object.fromEntries(
    decision.candidates.map((candidate) => [candidate.id, candidate.headroom]),
  );
  assert.equal(headroom.spark?.toFixed(2), "0.10");
  assert.equal(headroom.luna, 0.6);
});

/**
 * A Claude subscription with a Fable and an Opus model, Claude's weekly Fable limit at the given
 * percent, and a model on another account. The reply also has a scoped limit no backend uses.
 */
function claudeModelSetup(fableUsed: number | null) {
  const accounts = [makeAccount("claude", { liveUsage: { source: "claude" } }), makeAccount("b")];
  const backends = [
    makeBackend({
      id: "fable",
      account: "claude",
      model: "claude-fable-5-2",
      skills: { code: 10 },
    }),
    makeBackend({ id: "opus", account: "claude", model: "claude-opus-5-5", skills: { code: 9 } }),
    makeBackend({ id: "other", account: "b", skills: { code: 5 } }),
  ];
  // A null percent is a scoped limit Claude reports with no number, which is left out.
  const fable =
    fableUsed === null
      ? []
      : [
          percent("week", fableUsed, {
            model: "Fable",
            modelFamily: true,
            resetsAt: Date.parse("2026-11-28T02:00:00+00:00"),
          }),
        ];
  const usage = async (): Promise<LimitUsage[]> => [
    percent("5h", 10),
    percent("week", 40),
    ...fable,
    percent("week", 100, { model: "Sonnet", modelFamily: true }),
  ];
  return setup(makeConfig(backends, accounts), {}, undefined, live({ claude: usage }));
}

test("a Claude model whose scoped weekly limit is used up is skipped, and the account's other models are not", async () => {
  const { engine } = claudeModelSetup(100);
  const decision = await engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "opus");
  assert.equal(
    decision.excluded.find((entry) => entry.id === "fable")?.reason,
    "Usage limit for Fable reached",
  );
  const status = engine.status();
  assert.equal(status.accounts[0]?.headroom, 0.6);
  const ready = Object.fromEntries(status.backends.map((backend) => [backend.id, backend.ready]));
  assert.deepEqual(ready, { fable: false, opus: true, other: true });
});

test("a Claude model running low on its scoped weekly limit is ranked by what that limit has left", async () => {
  const { engine } = claudeModelSetup(90);
  const decision = await engine.route(ask("Fix this bug"));
  const headroom = Object.fromEntries(
    decision.candidates.map((candidate) => [candidate.id, candidate.headroom]),
  );
  assert.equal(headroom.fable?.toFixed(2), "0.10");
  assert.equal(headroom.opus, 0.6);
});

test("Claude's scoped limits for models no backend there uses, or with no usage, are left out", async () => {
  for (const [fableUsed, models] of [
    [20, ["Fable"]],
    [null, []],
  ] as const) {
    const { engine } = claudeModelSetup(fableUsed);
    await engine.refreshUsage();
    const limits = engine.status().accounts[0]?.limits ?? [];
    assert.deepEqual(
      limits.flatMap((limit) => (limit.model ? [limit.model] : [])),
      models,
    );
  }
});

/**
 * An Antigravity subscription with a model in each of two quota groups, the weekly share each
 * group has used, and a weaker model on another account. Antigravity reports no group for its
 * third model unless `gpt` is given. The usage is read before the test starts.
 */
async function antigravitySetup(used: { gemini: number; claude: number; gpt?: number }) {
  const accounts = [
    makeAccount("agy", { liveUsage: { source: "antigravity" }, limitScope: "model" }),
    makeAccount("b"),
  ];
  const backends = [
    makeBackend({
      id: "hydrogen",
      account: "agy",
      model: "gemini-4-hydrogen-{effort}",
      skills: { code: 10 },
    }),
    makeBackend({
      id: "opus",
      account: "agy",
      model: "claude-opus-4-6-thinking",
      skills: { code: 9 },
    }),
    makeBackend({ id: "oss", account: "agy", model: "gpt-oss-120b-medium", skills: { code: 3 } }),
    makeBackend({ id: "other", account: "b", skills: { code: 5 } }),
  ];
  const usage = async (): Promise<LimitUsage[]> => [
    percent("5h", 0, { model: "Gemini", modelFamily: true }),
    percent("week", used.gemini, { model: "Gemini", modelFamily: true }),
    percent("week", used.claude, { model: "Claude", modelFamily: true }),
    ...(used.gpt === undefined
      ? []
      : [percent("week", used.gpt, { model: "GPT", modelFamily: true })]),
  ];
  const { engine } = setup(
    makeConfig(backends, accounts),
    {},
    undefined,
    live({ antigravity: usage }),
  );
  await engine.checkUsageNow("agy");
  return engine;
}

test("an Antigravity model is ranked by what its own quota group has left", async () => {
  const engine = await antigravitySetup({ gemini: 60, claude: 10 });
  const decision = await engine.route(ask("Fix this bug"));
  const headroom = Object.fromEntries(
    decision.candidates.map((candidate) => [candidate.id, candidate.headroom]),
  );
  assert.equal(headroom.hydrogen, 0.4);
  assert.equal(headroom.opus, 0.9);
});

test("a model no provider limit covers has an unknown quota, not a full one", async () => {
  const engine = await antigravitySetup({ gemini: 60, claude: 10 });
  const decision = await engine.route(ask("Fix this bug"));
  const known = Object.fromEntries(
    decision.candidates.map((candidate) => [candidate.id, candidate.quotaKnown]),
  );
  assert.deepEqual(known, { hydrogen: true, opus: true, oss: false, other: false });
});

test("a prompt goes elsewhere before an Antigravity group runs out, and its other group stays in use", async () => {
  // 1% left is under the reserve, so the group's models are kept for when nothing else is left.
  const low = await antigravitySetup({ gemini: 99, claude: 10 });
  assert.equal((await low.route(ask("Fix this bug"))).backend, "opus");

  const spent = await antigravitySetup({ gemini: 100, claude: 10 });
  const decision = await spent.route(ask("Fix this bug"));
  assert.equal(decision.backend, "opus");
  assert.equal(
    decision.excluded.find((entry) => entry.id === "hydrogen")?.reason,
    "Usage limit for Gemini reached",
  );
});

test("an account with only per-model limits shows what its best model has left", async () => {
  for (const [used, left] of [
    [{ gemini: 99, claude: 60, gpt: 60 }, 0.4],
    [{ gemini: 100, claude: 100, gpt: 100 }, 0],
  ] as const) {
    const engine = await antigravitySetup(used);
    assert.equal(engine.status().accounts[0]?.headroom, left);
  }
});

test("a usage limit error that names a model pauses only that model, not the account", async () => {
  const message =
    "codex exited with 1: ERROR: You’ve hit your usage limit for gpt-5.3-codex-spark. Switch to another model now, or try again at 3:04 PM.";
  const { engine, ledger } = codexModelSetup(10, {
    spark: fails(new BackendError("rate_limit", message)),
    other: replies("from other"),
    luna: replies("from luna"),
  });
  const events = await collect(engine, ask("Fix this bug"));
  assert.equal(eventOf(events, "fallback")?.from, "spark");
  assert.equal(ledger.headroom(makeAccount("codex"), NOW).cooldownUntil, null);
  assert.equal(
    ledger.modelCooldown("spark", NOW)?.reason,
    "Usage limit for gpt-5.3-codex-spark reached",
  );

  const again = await engine.route(ask("Fix this bug"));
  assert.equal(again.backend, "luna");
  assert.equal(
    again.excluded.find((entry) => entry.id === "spark")?.reason,
    "Usage limit for gpt-5.3-codex-spark reached",
  );
});

test("a Codex limit pauses until the local time its error gives, not the fixed cooldown", async () => {
  const failure = classifyFailure(
    "ERROR: You’ve hit your usage limit for gpt-5.3-codex-spark. Switch to another model now, or try again at 3:04 PM.",
    "codex",
    1,
    NOW,
  );
  const { engine, ledger } = codexModelSetup(10, {
    spark: fails(failure),
    other: replies("from other"),
  });
  await collect(engine, ask("Fix this bug"));
  const resetAt = new Date(NOW);
  resetAt.setHours(15, 4, 0, 0);
  if (resetAt.getTime() <= NOW) resetAt.setDate(resetAt.getDate() + 1);
  assert.equal(ledger.modelCooldown("spark", NOW)?.until, resetAt.getTime());
});

test("a usage limit error that names no model still pauses the whole account", async () => {
  for (const message of [
    "codex exited with 1: ERROR: You’ve hit your usage limit. Try again at 3:04 PM.",
    "codex exited with 1: You've hit your usage limit for codex. Switch to another model now.",
    "copilot exited with 1: You have reached your monthly usage limit for premium requests.",
  ]) {
    const { engine, ledger } = codexModelSetup(10, {
      spark: fails(new BackendError("rate_limit", message)),
      other: replies("from other"),
    });
    await collect(engine, ask("Fix this bug"));
    const account = ledger.headroom(makeAccount("codex"), NOW);
    assert.equal(account.cooldownReason, "Provider limit reached", message);
    assert.equal(ledger.modelCooldown("spark", NOW), null, message);
  }
});

/** Claude Code's limit messages, as its program words them. */
const claudeLimits = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "fixtures", "claude-limit-errors.json"), "utf8"),
) as { modelScoped: { family: string; text: string }[]; accountWide: string[] };

/** The failure the claude-cli adapter reports for a message, classified the way it does. */
const claudeFailure = (text: string) => classifyFailure(text, "claude", 1);

/**
 * A Claude subscription with two Opus models, a Fable and a Sonnet model, plus an Opus model on
 * a second Claude account, all on a model whose first call fails with the given error.
 */
function claudeFamilySetup(failing: string, failure: BackendError) {
  const accounts = [makeAccount("claude"), makeAccount("work")];
  const backends = [
    ["fable", "claude", "claude-fable-5-2", 10],
    ["opus", "claude", "claude-opus-5-5", 9],
    ["opus-old", "claude", "claude-opus-4-7", 8],
    ["sonnet", "claude", "claude-sonnet-5-5", 7],
    ["work-opus", "work", "claude-opus-5-5", 6],
  ] as const;
  return setup(
    makeConfig(
      backends.map(([id, account, model, code]) =>
        makeBackend({ id, account, model, skills: { code } }),
      ),
      accounts,
    ),
    Object.fromEntries(
      backends.map(([id]) => [id, id === failing ? fails(failure) : replies(`from ${id}`)]),
    ),
  );
}

const FAMILY_BACKENDS: Record<string, string[]> = {
  Fable: ["fable"],
  Opus: ["opus", "opus-old"],
  Sonnet: ["sonnet"],
};

test("a Claude limit error for one model family pauses only that family on the account", async () => {
  for (const { family, text } of claudeLimits.modelScoped) {
    const failing = FAMILY_BACKENDS[family]?.[0] as string;
    const { engine, ledger } = claudeFamilySetup(failing, claudeFailure(text));
    const events = await collect(engine, ask("Fix this bug", { backend: failing }));
    assert.equal(eventOf(events, "fallback")?.from, failing, text);
    assert.ok(eventOf(events, "done"), text);
    assert.equal(ledger.headroom(makeAccount("claude"), NOW).cooldownUntil, null, text);
    for (const id of ["fable", "opus", "opus-old", "sonnet", "work-opus"]) {
      const paused = FAMILY_BACKENDS[family]?.includes(id);
      assert.equal(
        ledger.modelCooldown(id, NOW)?.reason,
        paused ? `Usage limit for ${family} reached` : undefined,
        `${text}: ${id}`,
      );
    }
    const again = await engine.route(ask("Fix this bug"));
    assert.ok(!FAMILY_BACKENDS[family]?.includes(again.backend), text);
  }
});

test("a Claude limit error for the account's own limits still pauses the whole account", async () => {
  for (const text of claudeLimits.accountWide) {
    const { engine, ledger } = claudeFamilySetup("opus", claudeFailure(text));
    await collect(engine, ask("Fix this bug", { backend: "opus" }));
    const account = ledger.headroom(makeAccount("claude"), NOW);
    assert.equal(account.cooldownReason, "Provider limit reached", text);
    assert.equal(ledger.modelCooldown("opus", NOW), null, text);
    assert.equal(ledger.headroom(makeAccount("work"), NOW).cooldownUntil, null, text);
  }
});

test("a Claude monthly spend limit pauses the account until the next month", async () => {
  const failure = classifyFailure("You've hit your monthly spend limit", "claude", 1, NOW);
  const { engine, ledger } = claudeFamilySetup("opus", failure);
  await collect(engine, ask("Fix this bug", { backend: "opus" }));
  assert.equal(ledger.headroom(makeAccount("claude"), NOW).cooldownUntil, Date.UTC(2026, 11, 1));
});

test("a limit naming a family the failing model isn't in pauses no family", async () => {
  const { engine, ledger } = claudeFamilySetup(
    "opus",
    new BackendError("rate_limit", "claude exited with 1: Fable limit reached"),
  );
  await collect(engine, ask("Fix this bug", { backend: "opus" }));
  assert.equal(ledger.modelCooldown("fable", NOW), null);
  assert.equal(
    ledger.headroom(makeAccount("claude"), NOW).cooldownReason,
    "Provider limit reached",
  );
});

const FIVE_HOUR_RESET = NOW + 2 * 60 * 60_000;

/**
 * A Claude subscription with a Fable and an Opus model on it and a model on another account.
 * Fable's call fails with a Fable limit error. Routing reads the account's usage with room
 * left; every read after that comes from the given reader. Counts every read.
 */
function claudeLiveLimitSetup(after: () => Promise<LimitUsage[]>) {
  const reads = { count: 0 };
  const read = async (): Promise<LimitUsage[]> => {
    reads.count += 1;
    return reads.count === 1 ? [percent("5h", 30), percent("week", 50)] : after();
  };
  const accounts = [makeAccount("claude", { liveUsage: { source: "claude" } }), makeAccount("b")];
  const backends = [
    makeBackend({
      id: "fable",
      account: "claude",
      model: "claude-fable-5-2",
      skills: { code: 10 },
    }),
    makeBackend({ id: "opus", account: "claude", model: "claude-opus-5-5", skills: { code: 9 } }),
    makeBackend({ id: "other", account: "b", skills: { code: 5 } }),
  ];
  const made = setup(
    makeConfig(backends, accounts),
    {
      fable: fails(claudeFailure("Fable limit reached")),
      opus: replies("from opus"),
      other: replies("from other"),
    },
    undefined,
    live({ claude: read }),
  );
  return { ...made, reads };
}

test("a Claude limit error reads the account's live usage again, and a used-up family keeps its family pause", async () => {
  const { engine, ledger, reads } = claudeLiveLimitSetup(async () => [
    percent("5h", 30),
    percent("week", 50),
    percent("week", 100, { model: "Fable", modelFamily: true }),
  ]);
  await collect(engine, ask("Fix this bug", { backend: "fable" }));
  // Once to route, then again right after the limit error, inside Claude's 5-minute interval.
  assert.equal(reads.count, 2);
  assert.equal(ledger.modelCooldown("fable", NOW)?.reason, "Usage limit for Fable reached");
  assert.equal(ledger.headroom(makeAccount("claude"), NOW).cooldownUntil, null);
  assert.equal((await engine.route(ask("Fix this bug"))).backend, "opus");
});

test("a Claude limit error whose live read shows the account's 5-hour limit used up pauses the account", async () => {
  const { engine, ledger } = claudeLiveLimitSetup(async () => [
    percent("5h", 100, { resetsAt: FIVE_HOUR_RESET }),
    percent("week", 50),
  ]);
  await collect(engine, ask("Fix this bug", { backend: "fable" }));
  const account = ledger.headroom(makeAccount("claude"), NOW);
  assert.equal(account.cooldownUntil, FIVE_HOUR_RESET);
  assert.equal(account.cooldownReason, "5-hour usage limit reached");
  const again = await engine.route(ask("Fix this bug"));
  assert.equal(again.backend, "other");
  assert.equal(
    again.excluded.find((entry) => entry.id === "opus")?.reason,
    "5-hour usage limit reached",
  );
});

test("a Claude limit error whose live read shows the weekly limit used up pauses the account until it resets", async () => {
  const weekReset = NOW + 3 * 24 * 60 * 60_000;
  const { engine, ledger } = claudeLiveLimitSetup(async () => [
    percent("5h", 100, { resetsAt: FIVE_HOUR_RESET }),
    percent("week", 100, { resetsAt: weekReset }),
  ]);
  await collect(engine, ask("Fix this bug", { backend: "fable" }));
  const account = ledger.headroom(makeAccount("claude"), NOW);
  assert.equal(account.cooldownUntil, weekReset);
  assert.equal(account.cooldownReason, "5-hour and weekly usage limits reached");
});

test("a Claude limit error makes no extra live read while the usage endpoint's 429 backoff lasts", async () => {
  const accounts = [makeAccount("claude", { liveUsage: { source: "claude" } }), makeAccount("b")];
  const backends = [
    makeBackend({
      id: "fable",
      account: "claude",
      model: "claude-fable-5-2",
      skills: { code: 10 },
    }),
    makeBackend({ id: "other", account: "b", skills: { code: 5 } }),
  ];
  let reads = 0;
  const { engine, ledger } = setup(
    makeConfig(backends, accounts),
    { fable: fails(claudeFailure("Fable limit reached")), other: replies("from other") },
    undefined,
    live({
      claude: async () => {
        reads += 1;
        throw new RateLimitError("Claude's usage endpoint answered 429", 10 * 60_000);
      },
    }),
  );
  await engine.refreshUsage();
  assert.equal(reads, 1);
  assert.ok((engine.status().accounts[0]?.liveRetryAt ?? 0) > NOW);
  const events = await collect(engine, ask("Fix this bug", { backend: "fable" }));
  assert.equal(outputOf(events), "from other");
  assert.equal(reads, 1);
  assert.equal(ledger.modelCooldown("fable", NOW)?.reason, "Usage limit for Fable reached");
  assert.equal(ledger.headroom(makeAccount("claude"), NOW).cooldownUntil, null);
});

const signedOut = () =>
  live({
    copilot: async () => {
      throw new LiveUsageError("Run gh auth login, or set GH_TOKEN, to read Copilot usage");
    },
  });

test("when live usage cannot be read, no numbers are made up and the reason is shown", async () => {
  const account = makeAccount("main", { liveUsage: { source: "copilot" } });
  const { engine } = setup(makeConfig(twoBackends(), [account]), {}, undefined, signedOut());
  await engine.refreshUsage();
  const [usage] = engine.status().accounts;
  assert.equal(usage?.source, "config");
  assert.deepEqual(usage?.limits, []);
  assert.equal(usage?.headroom, 1);
  assert.match(usage?.liveError ?? "", /gh auth login/);
  assert.equal((await engine.route(ask("Fix this bug"))).backend, "best");
});

test("while a provider is rate-limiting usage reads, the status says when it is asked next", async () => {
  const account = makeAccount("main", { liveUsage: { source: "copilot" } });
  const liveUsage = live({
    copilot: async () => {
      throw new RateLimitError("GitHub is limiting how often usage can be checked", 600_000);
    },
  });
  const { engine } = setup(makeConfig(twoBackends(), [account]), {}, undefined, liveUsage);
  await engine.refreshUsage();
  const [usage] = engine.status().accounts;
  assert.match(usage?.liveError ?? "", /limiting how often/);
  assert.equal(usage?.liveRetryAt, NOW + 600_000);
});

test("limits you set still apply while live usage cannot be read", async () => {
  const account = makeAccount("main", {
    liveUsage: { source: "copilot" },
    limits: [{ window: "month", usd: 5 }],
  });
  const { engine } = setup(makeConfig(twoBackends(), [account]), {}, undefined, signedOut());
  await engine.refreshUsage();
  const [usage] = engine.status().accounts;
  assert.equal(usage?.source, "config");
  assert.equal(usage?.limits[0]?.metric, "usd");
});

test("live usage is only read for accounts with a backend that is set up", async () => {
  let reads = 0;
  const account = makeAccount("main", { liveUsage: { source: "claude" } });
  const backend = makeBackend({ id: "pro", requiresEnv: ["CLAUDE_PRO_CONFIG_DIR"] });
  const liveUsage = live({
    claude: async () => {
      reads += 1;
      return [];
    },
  });
  const { engine } = setup(makeConfig([backend], [account]), {}, undefined, liveUsage);
  await engine.refreshUsage();
  assert.equal(reads, 0);
  assert.equal(engine.status().accounts[0]?.liveError, null);
});

function agentSetup(scripts: Record<string, Script>, mcp?: McpHub) {
  const backends = [
    makeBackend({ id: "api", adapter: "openai", skills: { code: 10, chat: 10 } }),
    makeBackend({ id: "claude", adapter: "claude-cli", skills: { code: 8, chat: 8 } }),
    makeBackend({ id: "copilot", adapter: "copilot", skills: { code: 6, chat: 6 } }),
  ];
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-work-"));
  return { ...setup(makeConfig(backends), scripts, mcp), folder };
}

test("a folder run goes only to CLI backends, which work in that folder", async () => {
  const { engine, calls, folder } = agentSetup({ claude: replies("edited") });
  try {
    const events = await collect(engine, { ...ask("Add a login form"), folder });
    const decision = eventOf(events, "decision")?.decision;
    assert.equal(decision?.backend, "claude");
    assert.match(decision?.excluded.find((entry) => entry.id === "api")?.reason ?? "", /folder/);
    assert.equal(calls[0]?.input.folder, folder);
    assert.equal(outputOf(events), "edited");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a chat with no folder runs tool-free on any backend", async () => {
  const { engine, calls, folder } = agentSetup({ api: replies("chat") });
  rmSync(folder, { recursive: true, force: true });
  const events = await collect(engine, ask("Add a login form"));
  assert.equal(eventOf(events, "decision")?.decision.backend, "api");
  assert.equal(calls[0]?.input.folder, undefined);
});

test("an agent gets the MCP servers set up here, attended or not, and a chat gets none", async () => {
  const script = path.join(os.tmpdir(), "notes-server.js");
  const notes = { name: "notes", command: "npx", args: [script], env: { NOTES_TOKEN: "secret" } };
  const hub = new McpHub([notes], os.tmpdir());
  const { engine, calls, folder } = agentSetup(
    { claude: replies("edited"), api: replies("chat") },
    hub,
  );
  try {
    await collect(engine, { ...ask("Add a login form"), folder });
    await collect(engine, { ...ask("Add a login form"), folder, unattended: true });
    await collect(engine, ask("Add a login form"));
    assert.deepEqual(
      calls.map(({ input }) => [input.unattended ?? false, input.mcpServers]),
      [
        [false, [notes]],
        [true, [notes]],
        [false, undefined],
      ],
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
    await hub.close();
  }
});

test("only an unattended agent gets settings of its own, with its repo's checks", async () => {
  const { engine, calls, folder } = agentSetup({ claude: replies("edited"), api: replies("chat") });
  const checks = ["npm test"];
  try {
    await collect(engine, { ...ask("Add a login form"), folder, checks, unattended: true });
    // A session you start in a folder, and a chat, whatever else the request says.
    await collect(engine, { ...ask("Add a login form"), folder, checks });
    await collect(engine, { ...ask("Add a login form"), checks, unattended: true });
    assert.deepEqual(
      calls.map(({ input }) => input.cliSettings),
      [unattendedSettings(checks, folder), undefined, undefined],
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a folder must be an absolute path to an existing folder", async () => {
  const { engine, folder } = agentSetup({});
  try {
    const file = path.join(folder, "notes.txt");
    writeFileSync(file, "x");
    for (const bad of ["relative/path", path.join(folder, "missing"), file, ""]) {
      await assert.rejects(engine.route({ ...ask("hi"), folder: bad }), RequestError, bad);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a picked API model cannot work in a folder", async () => {
  const { engine, folder } = agentSetup({});
  try {
    await assert.rejects(
      engine.route({ ...ask("hi", { backend: "api" }), folder }),
      /cannot take this prompt: .*folder/,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an agent's steps stream through, and are progress rather than output", async () => {
  const { engine, calls, folder } = agentSetup({
    claude: async function* () {
      yield { type: "step", tool: "Edit", summary: "Edited src/login.ts" };
      throw new BackendError("unavailable", "claude exited with 1: crashed");
    },
    copilot: async function* () {
      yield { type: "step", tool: "powershell", summary: "Ran `npm test`" };
      yield { type: "text", text: "Added the form." };
    },
  });
  try {
    const events = await collect(engine, { ...ask("Add a login form"), folder });
    assert.deepEqual(
      events.filter((event) => event.type !== "decision").map((event) => event.type),
      ["attempt", "step", "fallback", "attempt", "step", "text", "done"],
    );
    assert.equal(typeof eventOf(events, "attempt")?.startedAt, "number");
    assert.deepEqual(
      calls.map((call) => call.backend),
      ["claude", "copilot"],
    );
    assert.equal(outputOf(events), "Added the form.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an agent that takes over partway is told the folder may already hold changes", async () => {
  const backends = [
    makeBackend({ id: "claude", account: "max", adapter: "claude-cli", skills: { code: 8 } }),
    makeBackend({ id: "copilot", account: "ghcp", adapter: "copilot", skills: { code: 6 } }),
  ];
  const { engine, calls } = setup(makeConfig(backends, [makeAccount("max"), makeAccount("ghcp")]), {
    claude: async function* () {
      yield { type: "step", tool: "Edit", summary: "Edited src/login.ts" };
      throw new BackendError("rate_limit", "claude exited with 1: You've hit your limit");
    },
    copilot: replies("Finished the form."),
  });
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-work-"));
  try {
    const events = await collect(engine, { ...ask("Add a login form"), folder });
    assert.equal(outputOf(events), "Finished the form.");
    assert.equal(calls[0]?.input.messages.at(-1)?.content, "Add a login form");
    const handedOver = calls[1]?.input.messages.at(-1)?.content ?? "";
    assert.ok(handedOver.startsWith("Add a login form"));
    assert.match(handedOver, /another agent started this task in this folder/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an agent that times out is not restarted on another backend", async () => {
  const { engine, calls, folder } = agentSetup({
    claude: fails(new BackendError("timeout", "claude timed out")),
    copilot: replies("second"),
  });
  try {
    const events = await collect(engine, { ...ask("Add a login form"), folder });
    assert.equal(eventOf(events, "error")?.kind, "timeout");
    assert.deepEqual(
      calls.map((call) => call.backend),
      ["claude"],
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("status says which backends can work in a folder", () => {
  const { engine, folder } = agentSetup({});
  rmSync(folder, { recursive: true, force: true });
  const agents = engine
    .status()
    .backends.filter((backend) => backend.agent)
    .map((backend) => backend.id);
  assert.deepEqual(agents, ["claude", "copilot"]);
});

/** The status of a Claude API backend and an OpenAI one, as the environment sets them up. */
function claudeApiStatus(env: Record<string, string>) {
  const backends = [
    makeBackend({ id: "opus", adapter: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" }),
    makeBackend({ id: "gpt", adapter: "openai", apiKeyEnv: "OPENAI_API_KEY" }),
  ];
  const ledger = new UsageLedger(":memory:");
  const { adapters } = scriptedAdapters({});
  const status = new Engine({ config: makeConfig(backends), ledger, adapters, env }).status();
  ledger.close();
  const credentialOf = (id: string) =>
    status.backends.find((backend) => backend.id === id)?.credential;
  return { status, credentialOf };
}

test("status names the variable a Claude API backend's key comes from, never the key", () => {
  // A key wins over a sign-in that is there too, which is the trap this is here to show.
  const env = { ANTHROPIC_API_KEY: "sk-ant-secret", ANTHROPIC_CONFIG_DIR: antFolder() };
  const { status, credentialOf } = claudeApiStatus(env);
  assert.deepEqual(credentialOf("opus"), { type: "api-key", env: "ANTHROPIC_API_KEY" });
  assert.doesNotMatch(JSON.stringify(status), /sk-ant-secret/);
});

test("status names the profile a Claude API backend is signed in with, never its token", () => {
  const folder = antFolder(["default", "work"], { active: "work", token: "secret-token" });
  const { status, credentialOf } = claudeApiStatus({ ANTHROPIC_CONFIG_DIR: folder });
  assert.deepEqual(credentialOf("opus"), { type: "sign-in", profile: "work" });
  assert.doesNotMatch(JSON.stringify(status), /secret-token/);
});

test("status gives no credential for a Claude API backend without one, or another provider", () => {
  // An empty folder, so a sign-in on this computer can't count.
  const { credentialOf } = claudeApiStatus({ ANTHROPIC_CONFIG_DIR: antFolder([]) });
  assert.equal(credentialOf("opus"), null);
  assert.equal(credentialOf("gpt"), null);
});

test("custom instructions reach the routed model but not the decision model", async () => {
  const backends = [...twoBackends(), makeBackend({ id: "router", skills: { chat: 1 } })];
  const { engine, calls } = setup(makeConfig(backends, undefined, ["router"]), {
    router: replies('{"task":"code","complexity":2,"backend":"best","reason":"x"}'),
    best: replies("ok"),
  });
  engine.setInstructions("Answer in French.");
  await collect(engine, ask("Fix this bug"));
  assert.deepEqual(
    calls.map((call) => [call.backend, call.input.instructions]),
    [
      ["router", undefined],
      ["best", "Answer in French."],
    ],
  );
});

test("a new config takes effect without a restart", async () => {
  const { engine, calls } = setup(makeConfig([makeBackend({ id: "old" })]), {
    old: replies("old"),
    added: replies("added"),
  });
  engine.setConfig(makeConfig([makeBackend({ id: "added", skills: { chat: 9 } })]));
  assert.deepEqual(
    engine.status().backends.map((backend) => backend.id),
    ["added"],
  );
  assert.equal(outputOf(await collect(engine, ask("hi"))), "added");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["added"],
  );
});

/** An engine over `perCommand` CLI backends for each of copilot and codex, counting lookups. */
function cliEngine(perCommand: number, installed: (command: string) => boolean = () => true) {
  const backends = ["copilot", "codex"].flatMap((command) =>
    Array.from({ length: perCommand }, (_, index) =>
      makeBackend({ id: `${command}-${index}`, command, skills: { code: 10 - index, chat: 5 } }),
    ),
  );
  backends.push(makeBackend({ id: "router", command: "copilot", skills: { chat: 1 } }));
  const looked: string[] = [];
  const { adapters } = scriptedAdapters({
    router: replies('{"task":"code","complexity":2,"backend":"codex-0","reason":"x"}'),
  });
  const engine = new Engine({
    config: makeConfig(backends, undefined, ["router"]),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
    now: () => NOW,
    hasCommand: (command) => (looked.push(command), installed(command)),
  });
  return { engine, looked };
}

test("status looks up each CLI once, however many backends use it", () => {
  for (const perCommand of [1, 20]) {
    const { engine, looked } = cliEngine(perCommand);
    engine.status();
    assert.deepEqual([...looked].sort(), ["codex", "copilot"], `${perCommand} backends each`);
  }
});

test("a routing decision looks up each CLI once, however many backends use it", async () => {
  for (const perCommand of [1, 20]) {
    const { engine, looked } = cliEngine(perCommand);
    const decision = await engine.route(ask("Fix this bug"));
    assert.equal(decision.decidedBy, "router");
    assert.deepEqual([...looked].sort(), ["codex", "copilot"], `${perCommand} backends each`);
  }
});

test("a CLI installed or removed while the app runs is noticed on the next status", () => {
  let installed = false;
  const { engine } = cliEngine(2, () => installed);
  const available = () => engine.status().backends.filter((backend) => backend.available).length;
  assert.equal(available(), 0);
  installed = true;
  assert.equal(available(), 5);
  installed = false;
  assert.equal(available(), 0);
});

test("an image-gen prompt asks the backend for images, and a chat prompt does not", async () => {
  const painter = makeBackend({ id: "paint", adapter: "gemini", skills: { "image-gen": 9 } });
  const chatter = makeBackend({ id: "chat", skills: { chat: 9 } });
  const { engine, calls } = setup(makeConfig([painter, chatter]), {
    paint: replies("drawn"),
    chat: replies("hi"),
  });
  await collect(engine, ask("Draw a fox", { task: "image-gen" }));
  await collect(engine, ask("Say hi", { task: "chat" }));
  assert.deepEqual(
    calls.map((call) => [call.backend, call.input.images]),
    [
      ["paint", true],
      ["chat", false],
    ],
  );
});

const DOCKER = "How do I make a Docker image smaller?";
const FOX = "Draw a red fox in watercolor";
const screenshot = { name: "shot.png", mime: "image/png", data: "AAAA" };

/** A chat model, two that only make images, and one that only makes routing decisions. */
function pickSetup(scripts: Record<string, Script> = {}) {
  const accounts = ["main", "google", "spare"].map((id) => makeAccount(id));
  const backends = [
    makeBackend({ id: "opus", skills: { chat: 9, code: 9, document: 9 } }),
    makeBackend({ id: "paint", account: "google", skills: { "image-gen": 9 } }),
    makeBackend({ id: "sketch", account: "spare", trust: "low", skills: { "image-gen": 8 } }),
    makeBackend({ id: "chat", account: "spare", trust: "low", skills: { chat: 6 } }),
    makeBackend({ id: "decider", skills: {} }),
  ];
  return setup(makeConfig(backends, accounts), {
    opus: replies("from opus"),
    paint: replies("from paint"),
    sketch: replies("from sketch"),
    chat: replies("from chat"),
    ...scripts,
  });
}

test("a model you pick isn't refused over the guessed task, in a prompt or a rerun", async () => {
  for (const alone of [false, true]) {
    const { engine, calls } = pickSetup();
    const docker = await collect(engine, { ...ask(DOCKER, { backend: "opus" }), alone });
    assert.equal(outputOf(docker), "from opus");
    assert.equal(eventOf(docker, "decision")?.decision.task, "chat");
    const fox = await collect(engine, { ...ask(FOX, { backend: "paint" }), alone });
    assert.equal(outputOf(fox), "from paint");
    assert.equal(eventOf(fox, "decision")?.decision.task, "image-gen");
    assert.deepEqual(
      calls.map((call) => [call.backend, call.input.images]),
      [
        ["opus", false],
        ["paint", true],
      ],
    );
  }
});

test("a picked model that hits its limit hands over to one that does the same kind of task", async () => {
  const limited = fails(new BackendError("rate_limit", "usage limit reached"));
  const { engine, calls } = pickSetup({ opus: limited, paint: limited });
  assert.equal(outputOf(await collect(engine, ask(DOCKER, { backend: "opus" }))), "from chat");
  assert.equal(outputOf(await collect(engine, ask(FOX, { backend: "paint" }))), "from sketch");
  assert.deepEqual(
    calls.map((call) => call.input.images),
    [false, false, true, true],
  );
});

test("a picked model is still refused attachments it can't read, in a prompt or a rerun", async () => {
  for (const alone of [false, true]) {
    for (const backend of ["opus", "paint"]) {
      const { engine, calls } = pickSetup();
      const request = { ...ask(FOX, { backend }), attachments: [screenshot], alone };
      const events = await collect(engine, request);
      assert.match(
        eventOf(events, "error")?.message ?? "",
        new RegExp(`^${backend} cannot take this prompt: Cannot do vision$`),
      );
      assert.equal(calls.length, 0);
    }
  }
});

test("a picked model is still refused a private prompt it isn't trusted with", async () => {
  for (const alone of [false, true]) {
    for (const [backend, prompt] of [
      ["sketch", FOX],
      ["chat", DOCKER],
    ] as const) {
      const { engine, calls } = pickSetup();
      const events = await collect(engine, { ...ask(prompt, { backend, private: true }), alone });
      assert.match(eventOf(events, "error")?.message ?? "", /Not trusted with private data$/);
      assert.equal(calls.length, 0);
    }
  }
});

test("a pick is still refused a task you named, and a routing-only model any prompt", async () => {
  const { engine } = pickSetup();
  await assert.rejects(
    engine.route(ask(DOCKER, { backend: "opus", task: "image-gen" })),
    /opus cannot take this prompt: Cannot do image-gen/,
  );
  await assert.rejects(engine.route(ask("hello", { backend: "decider" })), /Cannot do chat/);
});

test("a decision marks the models only the guessed task left out, so a rerun can offer them", async () => {
  const { engine } = pickSetup();
  const offTask = async (request: RunRequest) =>
    (await engine.route(request)).excluded.filter((entry) => entry.offTask).map(({ id }) => id);
  assert.deepEqual(await offTask(ask("hello")), ["paint", "sketch"]);
  assert.deepEqual(await offTask(ask("hello", { private: true })), ["paint"]);
  assert.deepEqual(await offTask(ask("hello", { task: "chat" })), []);
  const pdf = { name: "a.pdf", mime: "application/pdf", data: "AAAA" };
  assert.deepEqual(await offTask({ ...ask("What does this say?"), attachments: [pdf] }), []);
});

test("a picked CLI works in a folder without a code score", async () => {
  const cli = makeBackend({ id: "cli", adapter: "claude-cli", skills: { chat: 7 } });
  const { engine } = setup(makeConfig([cli]), {});
  const request = { ...ask("Tidy this up", { backend: "cli" }), folder: os.tmpdir() };
  const decision = await engine.route(request);
  assert.deepEqual([decision.backend, decision.task], ["cli", "code"]);
});

test("a picked chat model its provider lists is asked for an image only when you name that task", async () => {
  const listed = makeBackend({ id: "listed", skills: {}, fromProvider: true });
  const { engine, calls } = setup(makeConfig([listed]), { listed: replies("ok") });
  await collect(engine, ask(DOCKER, { backend: "listed" }));
  await collect(engine, ask(FOX, { backend: "listed", task: "image-gen" }));
  assert.deepEqual(
    calls.map((call) => call.input.images),
    [false, true],
  );
});

/** A build's later turn: two earlier messages, then the fix it is asked for. */
const fixRound = (folder: string, thread: RunRequest["thread"]): RunRequest => ({
  messages: [
    { role: "user", content: "Build the login form" },
    { role: "assistant", content: "Opened a pull request." },
    { role: "user", content: "The checks failed: fix them" },
  ],
  folder,
  thread,
});

function buildSetup(scripts: Record<string, Script>) {
  const accounts = [makeAccount("max"), makeAccount("ghcp"), makeAccount("api")];
  const backends = [
    makeBackend({ id: "claude", account: "max", adapter: "claude-cli", skills: { code: 9 } }),
    makeBackend({ id: "copilot", account: "ghcp", adapter: "copilot", skills: { code: 6 } }),
    makeBackend({ id: "router", account: "api", skills: { chat: 1 } }),
  ];
  const verdict = { task: "code", complexity: 2, backend: "claude", reason: "best coder" };
  const made = setup(makeConfig(backends, accounts, ["router"]), {
    router: replies(JSON.stringify(verdict)),
    ...scripts,
  });
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-work-"));
  return { ...made, folder };
}

const backendsCalled = (calls: { backend: string }[]) => calls.map((call) => call.backend);

const painter = () => makeBackend({ id: "paint", adapter: "gemini", skills: { "image-gen": 9 } });

test("a guessed image request with no image backend is routed as text instead of failing", async () => {
  const { engine } = setup(makeConfig(twoBackends()), {});
  const chat = await engine.route(ask("Draw a logo for a bakery"));
  assert.equal(chat.task, "chat");
  assert.equal(chat.backend, "best");
  assert.match(chat.reason, /^Top score for chat .*no backend is available for image-gen$/);
  const code = await engine.route(ask("Draw a logo for my SQL course"));
  assert.equal(code.task, "code");
});

test("a guessed task no backend does goes to one that does chat or code", async () => {
  const route = (skills: RoutedBackend["skills"], prompt: string) =>
    setup(makeConfig([makeBackend({ id: "only", skills })]), {}).engine.route(ask(prompt));
  assert.equal((await route({ chat: 7 }, "Summarize this article")).task, "chat");
  assert.equal((await route({ code: 7 }, "Draw a logo for a bakery")).task, "code");
  await assert.rejects(route({ writing: 7 }, "hello"), /No backend is available for chat/);
});

test("a task set by a hint is never swapped for another", async () => {
  const { engine } = setup(makeConfig(twoBackends()), {});
  await assert.rejects(
    engine.route(ask("Draw a logo for a bakery", { task: "image-gen" })),
    /No backend is available for image-gen/,
  );
});

test("a guessed image request with only image backends lets the decision model say otherwise", async () => {
  const router = makeBackend({ id: "router", skills: {} });
  const config = makeConfig([painter(), ...twoBackends(), router], undefined, ["router"]);
  const routeAs = async (task: string, backend: string, hints: RunRequest["hints"] = {}) => {
    const verdict = { task, complexity: 1, backend, reason: "fits" };
    const { engine, calls } = setup(config, { router: replies(JSON.stringify(verdict)) });
    const decision = await engine.route(ask("Draw a logo for a bakery", hints));
    return { decision, asked: calls[0]?.input.messages[0]?.content ?? "" };
  };

  const text = await routeAs("code", "next");
  assert.match(text.asked, /^- paint \|[^]*^- best \|[^]*^- next \|/m);
  assert.equal(text.decision.task, "code");
  assert.equal(text.decision.backend, "next");
  assert.equal(text.decision.decidedBy, "router");

  const image = await routeAs("image-gen", "paint");
  assert.equal(image.decision.task, "image-gen");
  assert.equal(image.decision.backend, "paint");

  // With nothing to correct the guess, or a task you set, it stays an image request.
  for (const hints of [{ useDecisionModel: false }, { task: "image-gen" as const }]) {
    const { decision, asked } = await routeAs("code", "next", hints);
    assert.equal(asked, "");
    assert.equal(decision.backend, "paint");
    assert.deepEqual(
      decision.candidates.map((candidate) => candidate.id),
      ["paint"],
    );
  }
});

test("a build's first turn is routed as usual and keeps the CLI's session", async () => {
  const { engine, calls, folder } = buildSetup({
    claude: async function* () {
      yield { type: "session", id: "claude-1" };
      yield { type: "text", text: "Opened a pull request." };
    },
  });
  try {
    const events = await collect(engine, { ...ask("Build the login form"), folder, thread: {} });
    assert.deepEqual(backendsCalled(calls), ["router", "claude"]);
    assert.deepEqual(calls[1]?.input.session, {});
    assert.deepEqual(eventOf(events, "session"), {
      type: "session",
      backend: "claude",
      id: "claude-1",
    });
    // The session's id is no part of the answer.
    assert.equal(outputOf(events), "Opened a pull request.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a build's later turn stays on its backend and carries on its session, with no decision model", async () => {
  const { engine, calls, folder } = buildSetup({ copilot: replies("Fixed the checks.") });
  try {
    const events = await collect(engine, fixRound(folder, { backend: "copilot", session: "s1" }));
    // Copilot ranks below Claude and the decision model would pick Claude, but neither is asked.
    assert.deepEqual(backendsCalled(calls), ["copilot"]);
    const decision = eventOf(events, "decision")?.decision;
    assert.equal(decision?.backend, "copilot");
    assert.equal(decision?.decidedBy, "carry-on");
    assert.deepEqual(calls[0]?.input.session, { id: "s1" });
    assert.equal(outputOf(events), "Fixed the checks.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a later turn whose backend hits a limit moves on with the whole history, as a fresh session", async () => {
  const { engine, calls, folder } = buildSetup({
    copilot: async function* () {
      yield { type: "step", tool: "Edit", summary: "Edited src/login.ts" };
      throw new BackendError("rate_limit", "copilot exited with 1: out of premium requests");
    },
    claude: replies("Fixed the checks."),
  });
  try {
    const events = await collect(engine, fixRound(folder, { backend: "copilot", session: "s1" }));
    assert.deepEqual(backendsCalled(calls), ["copilot", "claude"]);
    const next = calls[1]?.input;
    assert.deepEqual(next?.session, {});
    assert.equal(next?.messages.length, 3);
    assert.match(next?.messages.at(-1)?.content ?? "", /another agent started this task/);
    assert.equal(outputOf(events), "Fixed the checks.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a later turn whose sign-in fails moves on too", async () => {
  const { engine, calls, folder } = buildSetup({
    copilot: fails(new BackendError("auth", "copilot exited with 1: not logged in")),
    claude: replies("Fixed the checks."),
  });
  try {
    await collect(engine, fixRound(folder, { backend: "copilot", session: "s1" }));
    assert.deepEqual(backendsCalled(calls), ["copilot", "claude"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a later turn that fails for another reason stays on its backend and stops", async () => {
  const { engine, calls, folder } = buildSetup({
    copilot: async function* () {
      yield { type: "step", tool: "Edit", summary: "Edited src/login.ts" };
      throw new BackendError("unavailable", "copilot exited with 1: crashed");
    },
    claude: replies("Fixed the checks."),
  });
  try {
    const events = await collect(engine, fixRound(folder, { backend: "copilot", session: "s1" }));
    assert.deepEqual(backendsCalled(calls), ["copilot"]);
    assert.equal(eventOf(events, "error")?.kind, "unavailable");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a session the CLI can't carry on starts afresh on the same backend with the whole history", async () => {
  const { engine, calls, folder } = buildSetup({
    copilot: async function* (input) {
      if (input.session?.id) {
        throw new BackendError("unavailable", "copilot exited with 1: no session s1");
      }
      yield { type: "session", id: "s2" };
      yield { type: "text", text: "Fixed the checks." };
    },
  });
  try {
    const events = await collect(engine, fixRound(folder, { backend: "copilot", session: "s1" }));
    assert.deepEqual(backendsCalled(calls), ["copilot", "copilot"]);
    assert.deepEqual(calls[1]?.input.session, {});
    assert.equal(calls[1]?.input.messages.length, 3);
    assert.equal(eventOf(events, "fallback"), undefined);
    assert.deepEqual(
      events.flatMap((event) => (event.type === "session" ? [event.id] : [])),
      ["s2"],
    );
    assert.equal(outputOf(events), "Fixed the checks.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a later turn whose backend is paused is routed without the decision model", async () => {
  const { engine, calls, ledger, folder } = buildSetup({ claude: replies("Fixed the checks.") });
  ledger.setCooldown("ghcp", NOW + 60_000, "Provider limit reached");
  try {
    const events = await collect(engine, fixRound(folder, { backend: "copilot", session: "s1" }));
    assert.deepEqual(backendsCalled(calls), ["claude"]);
    assert.deepEqual(calls[0]?.input.session, {});
    assert.notEqual(eventOf(events, "decision")?.decision.decidedBy, "router");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a chat never keeps a CLI session", async () => {
  const { engine, calls, folder } = buildSetup({ claude: replies("hi") });
  rmSync(folder, { recursive: true, force: true });
  await collect(engine, ask("Say hi", { backend: "claude" }));
  assert.equal(calls[0]?.input.session, undefined);
});

test("a kept CLI session is forgotten through its backend, and an unknown backend is ignored", async () => {
  const forgotten: [string, string][] = [];
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "claude", adapter: "claude-cli" })]),
    ledger: new UsageLedger(":memory:"),
    adapters: {},
    env: {},
    forgetSession: async (backend, id) => {
      forgotten.push([backend.id, id]);
    },
  });
  await engine.forgetCliSession("claude", "s1");
  await engine.forgetCliSession("gone", "s2");
  assert.deepEqual(forgotten, [["claude", "s1"]]);
});

function localSetup(options: { local?: Script; models?: ListedModel[] } = {}) {
  const server = { up: false };
  const clock = { now: NOW };
  const localServers = new LocalServers({
    ttlMs: 0,
    fetch: (async () => {
      if (!server.up) throw new TypeError("fetch failed");
      return new Response("{}");
    }) as typeof fetch,
  });
  const config = makeConfig(
    [
      makeBackend({
        id: "local",
        account: "ollama",
        baseUrl: "http://localhost:11434/v1",
        skills: { chat: 9 },
      }),
      makeBackend({ id: "cloud", skills: { chat: 5 }, trust: "low" }),
    ],
    [makeAccount("ollama", { kind: "free" }), makeAccount("main")],
  );
  const { adapters, calls } = scriptedAdapters({
    local: options.local ?? replies("home"),
    cloud: replies("away"),
  });
  const ledger = new UsageLedger(":memory:");
  const models = options.models;
  const modelLists = models ? new ModelLists({ openai: async () => [...models] }) : undefined;
  const engine = new Engine({
    config,
    ledger,
    adapters,
    localServers,
    modelLists,
    env: {},
    now: () => clock.now,
  });
  const view = () => engine.status().backends.find((backend) => backend.id === "local");
  return { engine, calls, server, view, clock };
}

/** Ollama's answer for a model it doesn't have, until `pulled.done`. */
function ollamaModel() {
  const pulled = { done: false };
  const local: Script = (input) =>
    pulled.done
      ? replies("home")(input)
      : fails(new BackendError("unavailable", 'HTTP 404: model "test-model" not found'))(input);
  return { pulled, local };
}

test("a local model its server doesn't have says so, and is tried again a minute later", async () => {
  const { pulled, local } = ollamaModel();
  const { engine, server, view, clock } = localSetup({ local });
  server.up = true;
  assert.equal(outputOf(await collect(engine, ask("hi"))), "away");
  assert.equal(view()?.reason, "Ollama doesn't have test-model");
  assert.equal(view()?.localModelMissing, true);

  pulled.done = true;
  clock.now += 59_000;
  assert.equal(outputOf(await collect(engine, ask("hi"))), "away", "skipped for a minute");
  clock.now += 1_000;
  assert.equal(outputOf(await collect(engine, ask("hi"))), "home");
  assert.equal(view()?.reason, null);
  assert.equal(view()?.localModelMissing, false);
});

test("Check again uses a local model pulled since it was missing, at once", async () => {
  const { pulled, local } = ollamaModel();
  const { engine, server, view } = localSetup({ local });
  server.up = true;
  await collect(engine, ask("hi"));
  assert.equal(view()?.ready, false);

  pulled.done = true;
  await engine.recheckLocal();
  assert.equal(view()?.ready, true);
  assert.equal(outputOf(await collect(engine, ask("hi"))), "home");
});

test("a local model its server doesn't list is used once it's listed, within a minute", async () => {
  const models: ListedModel[] = [{ id: "other", label: "Other", efforts: [], chat: true }];
  const { engine, server, view, clock } = localSetup({ models });
  server.up = true;
  await engine.refreshUsage();
  assert.equal(view()?.reason, "Ollama doesn't have test-model");
  assert.equal(view()?.localModelMissing, true);

  models.push({ id: "test-model", label: "Test", efforts: [], chat: true });
  clock.now += 30_000;
  await engine.refreshUsage();
  assert.equal(view()?.ready, false, "the list is read again after a minute, not sooner");
  clock.now += 30_000;
  await engine.refreshUsage();
  assert.equal(view()?.ready, true);
  assert.equal(outputOf(await collect(engine, ask("hi"))), "home");
});

test("Check again reads a local server's model list at once", async () => {
  const models: ListedModel[] = [];
  const { engine, server, view } = localSetup({ models });
  server.up = true;
  await engine.refreshUsage();
  assert.equal(view()?.ready, false);
  models.push({ id: "test-model", label: "Test", efforts: [], chat: true });
  await engine.recheckLocal();
  assert.equal(view()?.ready, true);
});

test("a local backend is routed to only while its server answers", async () => {
  const { engine, server, view } = localSetup();
  assert.equal(outputOf(await collect(engine, ask("hi"))), "away");
  assert.equal(view()?.available, false);
  assert.equal(view()?.reason, "Ollama isn't running on port 11434");

  server.up = true;
  assert.equal(outputOf(await collect(engine, ask("hi"))), "home");
  assert.equal(view()?.available, true);
  assert.equal(view()?.reason, null);
});

test("a trusted local backend takes private prompts", async () => {
  const { engine, server, calls } = localSetup();
  server.up = true;
  assert.equal(outputOf(await collect(engine, ask("hi", { private: true }))), "home");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["local"],
  );
});
