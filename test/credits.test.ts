// Spending a prepaid credit balance once a plan's windows are used up: an opt-in per account,
// off by default, and a hard stop whenever anything about it is in doubt.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { BackendError, LiveUsage, LiveUsageError, UsageLedger } from "model-backends";
import { parseConfig, readConfigSource } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { buildDecisionQuestions, fallbackOrder, rankCandidates } from "../src/router.ts";
import type { OptionGuide } from "../src/router.ts";
import type { LimitUsage, RunRequest } from "../src/types.ts";
import { UsedUpPlans } from "../src/used-up-plans.ts";
import { makeAccount, makeBackend, makeConfig, replies, scriptedAdapters } from "./helpers.ts";
import type { Script } from "./helpers.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Where a dashboard keeps its used-up plans, in a folder that doesn't exist yet. */
function plansFile(): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-plans-"));
  folders.push(folder);
  return path.join(folder, "nested", "used-up-plans.json");
}

const NOW = Date.UTC(2026, 11, 18, 12);
const ask = (content: string, extra: Partial<RunRequest> = {}): RunRequest => ({
  messages: [{ role: "user", content }],
  ...extra,
});

const percent = (window: LimitUsage["window"], used: number, model?: string): LimitUsage => ({
  window,
  metric: "percent",
  used,
  limit: 100,
  remaining: (100 - used) / 100,
  resetsAt: null,
  ...(model && { model }),
});

/** A credit balance as model-backends reports it: nothing used, and left until it's gone. */
const balance = (left: number): LimitUsage => ({
  window: "balance",
  metric: "credits",
  used: 0,
  limit: left,
  remaining: left > 0 ? 1 : 0,
  resetsAt: null,
});

const USED_UP = [percent("5h", 100), percent("week", 40)];

interface SetupOptions {
  spendCredits?: boolean;
  /** What the other account's monthly allowance has used, in percent. Unset, it has no numbers. */
  otherUsed?: number;
  /** The one backend the decision model names. */
  verdict?: string;
  /** The account the decision model is on, its own unless given. */
  judgeAccount?: string;
  reserve?: number;
  /** Where used-up plans are kept, to share between one dashboard and the next. */
  plans?: string;
  /** When the dashboard starts. */
  start?: number;
  /** What each backend does when it's called, beside the decision model. */
  scripts?: Record<string, Script>;
}

/** A Codex account with the strongest model and these limits, beside a weaker model elsewhere. */
function creditSetup(limits: LimitUsage[], options: SetupOptions = {}) {
  const { spendCredits = true, otherUsed, verdict, judgeAccount = "judge" } = options;
  const other = otherUsed === undefined ? {} : { liveUsage: { source: "copilot" as const } };
  const accounts = [
    makeAccount("codex", { liveUsage: { source: "codex" } }),
    makeAccount("other", other),
    makeAccount("judge"),
  ];
  const backends = [
    makeBackend({ id: "best", account: "codex", adapter: "codex", skills: { code: 10, chat: 10 } }),
    makeBackend({
      id: "next",
      account: "other",
      adapter: "copilot",
      skills: { code: 3, chat: 3 },
      speed: 1,
    }),
    makeBackend({ id: "decide", account: judgeAccount, skills: { chat: 1 } }),
  ];
  const config = makeConfig(backends, accounts, verdict ? ["decide"] : []);
  if (spendCredits) config.creditAccounts.add("codex");
  if (options.reserve !== undefined) config.router.reserve = options.reserve;
  const clock = { now: options.start ?? NOW };
  const codex = { read: async (): Promise<LimitUsage[]> => limits };
  const copilot = { read: async (): Promise<LimitUsage[]> => [percent("month", otherUsed ?? 0)] };
  const liveUsage = new LiveUsage(
    { codex: () => codex.read(), copilot: () => copilot.read() },
    { now: () => clock.now },
  );
  const ledger = new UsageLedger(":memory:");
  const { adapters, calls } = scriptedAdapters({
    decide: replies(
      JSON.stringify({ task: "code", complexity: 1, backend: verdict, reason: "strongest" }),
    ),
    ...options.scripts,
  });
  const engine = new Engine({
    config,
    ledger,
    adapters,
    liveUsage,
    usedUpPlans: options.plans === undefined ? undefined : new UsedUpPlans(options.plans),
    env: {},
    now: () => clock.now,
  });
  const codexStatus = async () => {
    await engine.refreshUsage();
    const status = engine.status();
    const account = status.accounts.find((entry) => entry.id === "codex");
    const best = status.backends.find((entry) => entry.id === "best");
    assert.ok(account && best);
    return { account, best };
  };
  return { engine, ledger, calls, clock, codex, copilot, codexStatus };
}

/** Checks that Codex can't be routed to or picked, and that nothing reads as spending credits. */
async function assertHardStop(
  made: ReturnType<typeof creditSetup>,
  message = "Codex must be stopped",
  reason = "Usage limit reached",
) {
  const { account, best } = await made.codexStatus();
  assert.equal(account.headroom, 0, message);
  assert.notEqual(account.credits, "spending", message);
  assert.equal(best.ready, false, message);
  assert.equal(best.reason, reason, message);
  const decision = await made.engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "next", message);
  assert.ok(!decision.fallbacks.includes("best"), message);
  assert.ok(!decision.candidates.some((candidate) => candidate.id === "best"), message);
  await assert.rejects(
    made.engine.route(ask("Fix this bug", { hints: { backend: "best" } })),
    { message: `${best.label} cannot take this prompt: ${reason}` },
    message,
  );
}

const configWith = (liveUsage: string, env = {}) =>
  parseConfig(
    `accounts: { a: { label: A, liveUsage: ${liveUsage} } }\nbackends:\n  - { id: x, account: a, adapter: codex, model: m, skills: {} }`,
    env,
    os.tmpdir(),
  );

test("an account spends credits only when its config says true", () => {
  assert.deepEqual([...configWith("{ source: codex }").creditAccounts], []);
  assert.deepEqual([...configWith("{ source: codex, spendCredits: false }").creditAccounts], []);
  assert.deepEqual([...configWith("{ source: codex, spendCredits: true }").creditAccounts], ["a"]);
  // Anything that isn't plainly true or false is turned away rather than read as either.
  for (const value of ['"true"', "yes", "1", "null", '"${SPEND}"']) {
    assert.throws(
      () => configWith(`{ source: codex, spendCredits: ${value} }`, { SPEND: "true" }),
      /accounts\.a\.liveUsage\.spendCredits must be true or false/,
      value,
    );
  }
});

test("the option is turned away on an account whose provider has no credit balance", () => {
  for (const source of ["copilot", "claude", "antigravity"]) {
    assert.throws(
      () => configWith(`{ source: ${source}, spendCredits: true }`),
      new RegExp(
        `accounts\\.a\\.liveUsage\\.spendCredits only works with source codex.*${source} has no credit balance`,
      ),
    );
  }
});

test("no shipped config spends credits", () => {
  for (const name of ["switchboard", "starter"]) {
    const file = path.join(import.meta.dirname, "..", "config", `${name}.yaml`);
    assert.deepEqual([...parseConfig(readConfigSource(file), {}).creditAccounts], [], name);
  }
});

test("with the option off, a used-up plan is a hard stop however many credits are left", async () => {
  const made = creditSetup([...USED_UP, balance(2447.24)], { spendCredits: false });
  await assertHardStop(made);
  assert.equal((await made.codexStatus()).account.credits, "off");
});

test("with the option off, a balance and no plan windows is a hard stop too", async () => {
  // Every call would spend credits, so the balance must not read as a full account.
  await assertHardStop(creditSetup([balance(500)], { spendCredits: false }));
});

test("with the option on, one used-up window is enough to start spending the balance", async () => {
  const { account, best } = await creditSetup([...USED_UP, balance(12.5)]).codexStatus();
  assert.equal(account.credits, "spending");
  assert.equal(account.headroom, 0, "no plan quota is left, so none is claimed");
  assert.equal(best.ready, true);
  assert.equal(best.reason, null);
});

test("a balance is not touched while every plan window has something left", async () => {
  const made = creditSetup([percent("5h", 95), percent("week", 40), balance(12.5)]);
  const { account } = await made.codexStatus();
  assert.equal(account.credits, "standby");
  assert.equal(account.headroom, 0.05);
  const decision = await made.engine.route(ask("Fix this bug"));
  const best = decision.candidates.find((candidate) => candidate.id === "best");
  assert.equal(best?.costClass, "subscription");
  assert.equal(best?.headroom, 0.05);
});

test("a zero, missing or unreadable balance is no balance", async () => {
  await assertHardStop(creditSetup([...USED_UP, balance(0)]), "zero");
  await assertHardStop(creditSetup(USED_UP), "missing");
  await assertHardStop(
    creditSetup([...USED_UP, { ...balance(0), limit: NaN, remaining: 1 }]),
    "NaN",
  );
});

test("credits stop being spent as soon as the balance can't be read, and start again once it can", async () => {
  const made = creditSetup([...USED_UP, balance(12.5)]);
  assert.equal((await made.codexStatus()).account.credits, "spending");
  const read = made.codex.read;
  made.codex.read = async () => {
    throw new LiveUsageError("OpenAI returned HTTP 500");
  };
  made.clock.now += 2 * 60_000;
  await assertHardStop(made);
  made.codex.read = read;
  made.clock.now += 2 * 60_000;
  assert.equal((await made.codexStatus()).account.credits, "spending");
});

test("a used-up plan stays stopped when its numbers get too old to show, until it resets", async () => {
  const reset = NOW + 60 * 60_000;
  for (const spendCredits of [false, true]) {
    const used = { ...percent("5h", 100), resetsAt: reset };
    const made = creditSetup([used, percent("week", 40), balance(12.5)], { spendCredits });
    await made.codexStatus();
    made.codex.read = async () => {
      throw new LiveUsageError("OpenAI returned HTTP 500");
    };
    // LiveUsage drops a reading after 15 minutes, which must not make the account look unused.
    made.clock.now = NOW + 30 * 60_000;
    await assertHardStop(made, `spendCredits: ${spendCredits}`);
    made.clock.now = reset + 1;
    assert.equal((await made.codexStatus()).best.ready, true, "its window has reset");
  }
});

test("a used-up plan with no reset time stays stopped until a read says otherwise", async () => {
  const made = creditSetup([balance(12.5)], { spendCredits: false });
  await made.codexStatus();
  made.codex.read = async () => {
    throw new LiveUsageError("OpenAI returned HTTP 500");
  };
  made.clock.now = NOW + 24 * 60 * 60_000;
  await assertHardStop(made);
  made.codex.read = async () => [percent("5h", 10), balance(12.5)];
  made.clock.now += 2 * 60_000;
  assert.equal((await made.codexStatus()).best.ready, true);
});

const UNREAD = "Its usage hasn't been read, so it might spend credits";
const unreadable = async (): Promise<LimitUsage[]> => {
  throw new LiveUsageError("OpenAI returned HTTP 500");
};

/** A dashboard started again on the same saved plans, at a time when OpenAI can't be read. */
function restarted(plans: string, now: number, spendCredits: boolean) {
  const made = creditSetup([], { plans, spendCredits, start: now });
  made.codex.read = unreadable;
  return made;
}

test("a used-up plan stays stopped across a restart until its window resets", async () => {
  const reset = NOW + 60 * 60_000;
  for (const spendCredits of [false, true]) {
    const plans = plansFile();
    const used = [{ ...percent("5h", 100), resetsAt: reset }, balance(12.5)];
    // Only read, as at startup: nothing has asked for a status or a route yet.
    await creditSetup(used, { plans, spendCredits }).engine.refreshUsage();

    const made = restarted(plans, NOW + 30 * 60_000, spendCredits);
    await assertHardStop(made, `spendCredits: ${spendCredits}`);
    const { account } = await made.codexStatus();
    assert.equal(account.stop, "used-up");
    assert.equal(account.planBackAt, reset);

    made.clock.now = reset + 1;
    const back = await made.codexStatus();
    assert.equal(back.best.ready, true, "its window has reset");
    assert.equal(back.account.stop, null);
  }
});

test("a used-up plan with no reset time stays stopped across restarts until a read succeeds", async () => {
  const plans = plansFile();
  await creditSetup([balance(12.5)], { plans, spendCredits: true }).engine.checkUsageNow("codex");
  // Opted in, so only the saved plan can be what stops it.
  const later = NOW + 24 * 60 * 60_000;
  const made = restarted(plans, later, true);
  await assertHardStop(made);
  assert.equal((await made.codexStatus()).account.planBackAt, null);

  made.codex.read = async () => [percent("5h", 10), balance(12.5)];
  made.clock.now += 2 * 60_000;
  assert.equal((await made.codexStatus()).best.ready, true);
  const again = await restarted(plans, later + 5 * 60_000, true).codexStatus();
  assert.equal(again.account.stop, null, "the read cleared what was saved");
});

test("Codex is not routed to before its usage is read, unless it may spend credits", async () => {
  const off = creditSetup([percent("5h", 10), balance(12.5)], { spendCredits: false });
  const read = off.codex.read;
  off.codex.read = unreadable;
  await assertHardStop(off, "never read", UNREAD);
  assert.equal((await off.codexStatus()).account.stop, "unread");
  off.codex.read = read;
  off.clock.now += 2 * 60_000;
  const { account, best } = await off.codexStatus();
  assert.equal(best.ready, true, "one read is enough");
  assert.equal(account.stop, null);

  // That reading had quota left, so it getting too old to show doesn't stop the account yet.
  off.codex.read = unreadable;
  off.clock.now += 30 * 60_000;
  assert.equal((await off.codexStatus()).best.ready, true);

  const on = creditSetup([], { spendCredits: true });
  on.codex.read = unreadable;
  assert.equal((await on.codexStatus()).best.ready, true);
});

const STALE = "Its last usage reading is too old, so it might spend credits";
const HOUR = 60 * 60_000;

test("a reading with usage left keeps Codex available for an hour, then a read must succeed", async () => {
  const made = creditSetup([percent("5h", 10), balance(12.5)], { spendCredits: false });
  const read = made.codex.read;
  await made.codexStatus();
  made.codex.read = unreadable;
  for (const minutes of [2, 30, 59]) {
    made.clock.now = NOW + minutes * 60_000;
    const { account, best } = await made.codexStatus();
    assert.equal(best.ready, true, `${minutes} minutes`);
    assert.equal(account.stop, null, `${minutes} minutes`);
  }

  made.clock.now = NOW + HOUR;
  await assertHardStop(made, "an hour old", STALE);
  assert.equal((await made.codexStatus()).account.stop, "stale");
  made.clock.now = NOW + 24 * HOUR;
  await assertHardStop(made, "a day old", STALE);

  made.codex.read = read;
  made.clock.now += 2 * 60_000;
  const { account, best } = await made.codexStatus();
  assert.equal(best.ready, true, "one read is enough");
  assert.equal(account.stop, null);
});

test("an old reading doesn't stop an account that may spend credits, or one without any", async () => {
  const made = creditSetup([percent("5h", 10), balance(12.5)], { otherUsed: 10 });
  await made.codexStatus();
  made.codex.read = unreadable;
  made.copilot.read = unreadable;
  made.clock.now = NOW + 24 * HOUR;
  const { account, best } = await made.codexStatus();
  assert.equal(best.ready, true);
  assert.equal(account.stop, null);
  const { accounts, backends } = made.engine.status();
  assert.equal(accounts.find((entry) => entry.id === "other")?.stop, null);
  assert.equal(backends.find((entry) => entry.id === "next")?.ready, true);
});

test("a plan that resets while Codex can't be read is trusted for an hour from then", async () => {
  const reset = NOW + 3 * HOUR;
  const used = [{ ...percent("5h", 100), resetsAt: reset }, balance(12.5)];
  const plans = plansFile();
  const running = creditSetup(used, { plans, spendCredits: false });
  await running.codexStatus();
  running.codex.read = unreadable;
  // The same goes for a plan known only from what the dashboard before this one saved.
  for (const made of [running, restarted(plans, NOW + HOUR, false)]) {
    made.clock.now = reset - 1;
    assert.equal((await made.codexStatus()).account.stop, "used-up");
    made.clock.now = reset + HOUR - 1;
    assert.equal((await made.codexStatus()).best.ready, true);
    made.clock.now = reset + HOUR;
    await assertHardStop(made, "an hour after the reset", STALE);
  }
});

const MINUTE = 60_000;

/** A Codex account read once with these limits, whose reads fail from then on. */
async function readOnce(limits: LimitUsage[], spendCredits = false) {
  const made = creditSetup(limits, { spendCredits });
  await made.engine.refreshUsage();
  made.codex.read = unreadable;
  return made;
}

test("a used-up plan is used again as soon as it resets, though reads fail and its old numbers are kept", async () => {
  const reset = NOW + 5 * MINUTE;
  for (const spendCredits of [false, true]) {
    const used = { ...percent("5h", 100), resetsAt: reset };
    const made = await readOnce([used, balance(0)], spendCredits);
    made.clock.now = reset - 1;
    await assertHardStop(made, "before the reset");

    made.clock.now = reset;
    const { account, best } = await made.codexStatus();
    assert.equal(account.liveError, "OpenAI returned HTTP 500");
    assert.equal(best.ready, true);
    assert.equal(best.reason, null);
    assert.notEqual(account.credits, "spending", "the plan pays again");
    const decision = await made.engine.route(ask("Fix this bug"));
    assert.equal(decision.backend, "best");
    // Nothing has been read since the reset, so no figure is claimed for it.
    const candidate = decision.candidates.find((entry) => entry.id === "best");
    assert.equal(candidate?.quotaKnown, false);
    assert.deepEqual(account.limits, [balance(0)]);
    assert.deepEqual(account.resetLimits, [used]);
  }
});

test("a plan with another window still used up stays skipped after one of them resets", async () => {
  const reset = NOW + 5 * MINUTE;
  const fiveHour = { ...percent("5h", 100), resetsAt: reset };
  for (const resetsAt of [NOW + 24 * HOUR, null]) {
    const made = await readOnce([fiveHour, { ...percent("week", 100), resetsAt }]);
    made.clock.now = reset + 1;
    await assertHardStop(made, `the week resets at ${resetsAt}`);
  }
});

test("after a reset, the windows that didn't reset still say what's left", async () => {
  const reset = NOW + 5 * MINUTE;
  const week = { ...percent("week", 40), resetsAt: NOW + 24 * HOUR };
  const made = await readOnce([{ ...percent("5h", 100), resetsAt: reset }, week]);
  made.clock.now = reset + 1;
  assert.deepEqual((await made.codexStatus()).account.limits, [week]);
  const decision = await made.engine.route(ask("Fix this bug"));
  const best = decision.candidates.find((candidate) => candidate.id === "best");
  assert.equal(best?.quotaKnown, true);
  assert.equal(best?.headroom, 0.6);
});

test("a plan read as used up after its reset time is still skipped", async () => {
  // The provider was asked after the time it gave, so its answer isn't an old one.
  const made = creditSetup([{ ...percent("5h", 100), resetsAt: NOW - 1 }], {
    spendCredits: false,
  });
  await assertHardStop(made);
});

test("a model whose own limit resets is used again while reads fail", async () => {
  const reset = NOW + 5 * MINUTE;
  const own = { ...percent("5h", 100, "test-model"), resetsAt: reset };
  const made = await readOnce([percent("week", 40), own]);
  made.clock.now = reset - 1;
  assert.equal((await made.codexStatus()).best.reason, "Usage limit for test-model reached");
  made.clock.now = reset;
  assert.equal((await made.codexStatus()).best.ready, true);
});

test("a fallback whose reading got old during a long run is read again before it's skipped", async () => {
  for (const readable of [true, false]) {
    const made = creditSetup([percent("5h", 10), balance(12.5)], {
      spendCredits: false,
      scripts: {
        // Two hours pass in which nothing else reads usage.
        // eslint-disable-next-line require-yield
        next: async function* () {
          made.clock.now += 2 * HOUR;
          if (!readable) made.codex.read = unreadable;
          throw new BackendError("rate_limit", "Limit reached");
        },
        best: replies("done"),
      },
    });
    const request = ask("Fix this bug", { hints: { backend: "next" } });
    for await (const event of made.engine.run(request, new AbortController().signal)) void event;
    assert.deepEqual(
      made.calls.map((call) => call.backend),
      readable ? ["next", "best"] : ["next"],
    );
  }
});

test("a saved plan that reset while the dashboard was off says nothing about usage since", async () => {
  const plans = plansFile();
  const used = { ...percent("5h", 100), resetsAt: NOW + 60_000 };
  await creditSetup([used], { plans, spendCredits: false }).engine.refreshUsage();
  const store = new UsedUpPlans(plans);
  assert.deepEqual([...store.load()], [["codex", NOW + 60_000]]);
  await assertHardStop(restarted(plans, NOW + 7 * 24 * 60 * 60_000, false), "unread", UNREAD);
});

test("an account whose provider has no credits stays available when it was never read", async () => {
  const made = creditSetup([], { otherUsed: 0 });
  await made.engine.refreshUsage();
  made.clock.now += 60 * 60_000;
  const other = made.engine.status().accounts.find((entry) => entry.id === "other");
  assert.equal(other?.stop, null);
  assert.equal(other?.headroom, 1);
});

test("a damaged file of used-up plans counts as none, and the next one saved replaces it", () => {
  const file = plansFile();
  mkdirSync(path.dirname(file), { recursive: true });
  for (const text of ["{not json", "null", "[1]", '{"codex":"soon"}']) {
    writeFileSync(file, text);
    assert.deepEqual([...new UsedUpPlans(file).load()], [], text);
  }
  new UsedUpPlans(file).save(new Map([["codex", Infinity]]));
  assert.deepEqual([...new UsedUpPlans(file).load()], [["codex", Infinity]]);
});

test("a used-up plan that couldn't be saved still stops the account, and is saved later", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const plans = plansFile();
  // A file where the folder should be makes the save fail.
  writeFileSync(path.dirname(plans), "");
  const made = creditSetup(USED_UP, { plans, spendCredits: true });
  await assertHardStop(made);
  assert.equal(logged.mock.callCount(), 1, "logged once, not on every read");
  rmSync(path.dirname(plans));
  await made.engine.refreshUsage();
  assert.deepEqual([...new UsedUpPlans(plans).load()], [["codex", Infinity]]);
});

test("a pause of yours still stops an account that is spending credits", async () => {
  const made = creditSetup([...USED_UP, balance(12.5)]);
  made.engine.setCooldown("codex", 60);
  const { best } = await made.codexStatus();
  assert.equal(best.ready, false);
  assert.equal(best.reason, "Paused by you");
  const decision = await made.engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "next");
  assert.ok(!decision.fallbacks.includes("best"));
});

test("a model whose own limit is used up is skipped, credits or not", async () => {
  // The model id makeBackend gives a backend is what its own limit is matched to.
  const model = makeBackend({ id: "best" }).model;
  const made = creditSetup([...USED_UP, balance(12.5), percent("5h", 100, model)]);
  const { best } = await made.codexStatus();
  assert.equal(best.ready, false);
  assert.match(best.reason ?? "", /^Usage limit for .* reached$/);
});

test("spending credits ranks below any account with plan quota left, however little", async () => {
  // 1% left is under the reserve, and with no reserve nothing is, so neither decides this alone.
  for (const reserve of [0.05, 0]) {
    const made = creditSetup([...USED_UP, balance(9000)], { otherUsed: 99, reserve });
    const { ranked, fallbacks, backend } = await made.engine
      .route(ask("Fix this bug"))
      .then((decision) => ({ ...decision, ranked: decision.candidates }));
    assert.equal(backend, "next");
    assert.deepEqual(fallbacks.at(-1), "best");
    const best = ranked.at(-1);
    assert.equal(best?.id, "best");
    assert.equal(best?.headroom, 0);
    assert.equal(best?.costClass, "credits");
  }
});

test("credits are spent when no account with quota left can take the prompt", async () => {
  const made = creditSetup([...USED_UP, balance(12.5)]);
  made.engine.setCooldown("other", 60);
  made.engine.setCooldown("judge", 60);
  const decision = await made.engine.route(ask("Fix this bug"));
  assert.equal(decision.backend, "best");
  assert.equal(decision.candidates[0]?.costClass, "credits");
});

test("the decision model sees which option spends credits, and can't pick it over plan quota", async () => {
  const made = creditSetup([...USED_UP, balance(12.5)], { verdict: "best", otherUsed: 99 });
  const decision = await made.engine.route(ask("Fix this bug"));
  const prompt = made.calls.find((call) => call.backend === "decide")?.input.messages[0]?.content;
  const row = prompt?.split("\n").find((line) => line.startsWith("- best |")) ?? "";
  assert.match(row, /\| credits \|/);
  assert.match(row, /\| plan used up, spending credits \|/);
  assert.doesNotMatch(row, /quota left|subscription/);
  assert.equal(decision.backend, "next");
  assert.match(decision.reason, /picked a backend that would spend credits/);
});

test("a decision model on an account that is spending credits isn't asked", async () => {
  // Choosing a backend would cost credits on every prompt, even those routed elsewhere.
  const made = creditSetup([...USED_UP, balance(12.5)], {
    verdict: "best",
    judgeAccount: "codex",
  });
  await made.engine.route(ask("Fix this bug"));
  assert.deepEqual(made.calls, []);
});

test("agent work leaves a backend that would spend credits while another has quota left", async () => {
  const request = ask("Carry on", { folder: os.tmpdir(), thread: { backend: "best" } });
  const spending = creditSetup([...USED_UP, balance(12.5)]);
  const moved = await spending.engine.route(request);
  assert.equal(moved.backend, "next");
  assert.match(moved.reason, /can't carry on \(its plan is used up and it would spend credits\)/);

  // With nothing else to carry on with, the opt-in lets it finish on credits.
  spending.engine.setCooldown("other", 60);
  const stayed = await spending.engine.route(request);
  assert.equal(stayed.backend, "best");
  assert.equal(stayed.decidedBy, "carry-on");
});

test("typed decision models are told an option spends credits, not that it's in a subscription", () => {
  const backends = [makeBackend({ id: "a", account: "a" }), makeBackend({ id: "b", account: "b" })];
  const ranked = rankCandidates(
    [
      { backend: backends[0]!, account: makeAccount("a"), headroom: 0, spendingCredits: true },
      { backend: backends[1]!, account: makeAccount("b"), headroom: 0.5 },
    ],
    "chat",
    "balanced",
    1,
    0.05,
  );
  const byId = new Map(backends.map((backend) => [backend.id, backend]));
  const { backend } = buildDecisionQuestions({ request: "hi" }, ranked, byId, "balanced")
    .questions as { backend: { criteria: Record<string, OptionGuide> } };
  assert.match(backend.criteria.a?.cost ?? "", /^paid from the account's credit balance/);
  assert.equal(backend.criteria.a?.quota, "plan used up, spending credits");
  assert.equal(backend.criteria.b?.quota, "50% quota left");
});

test("fallbacks reach an account that is spending credits after every other", () => {
  const account = (id: string, headroom: number, spendingCredits = false) => ({
    backend: makeBackend({ id, account: id, skills: { chat: spendingCredits ? 10 : 1 } }),
    account: makeAccount(id),
    headroom,
    spendingCredits,
  });
  const inputs = [account("credits", 0, true), account("low", 0.01), account("full", 1)];
  const ranked = rankCandidates(inputs, "chat", "quality", 3, 0);
  assert.deepEqual(
    ranked.map((candidate) => candidate.id),
    ["full", "low", "credits"],
  );
  assert.deepEqual(fallbackOrder(ranked, "full", 0.05), ["low", "credits"]);
});
