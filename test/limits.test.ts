import assert from "node:assert/strict";
import { test } from "node:test";
import {
  accountName,
  accountStatus,
  costGapNote,
  creditBalanceLabel,
  creditNote,
  credentialNote,
  hasPausedModel,
  isModelPaused,
  limitModelName,
  modelsPausedUntil,
  readyGroups,
  resetNote,
  stopNote,
  usageGroups,
} from "../public/limits.js";

const backends = [
  { account: "codex", model: "gpt-5.3-codex-spark", label: "Codex · GPT-5.3-Codex-Spark" },
  { account: "copilot", model: "gpt-6-luna", label: "Copilot · GPT-6 Luna" },
  { account: "codex", model: "plain", label: "Plain" },
];

const limit = (model?: string) => ({ window: "5h", model });

test("a model's own limit is named after that account's backend for the model", () => {
  assert.equal(
    limitModelName(limit("GPT-5.3-Codex-Spark"), backends, "codex"),
    "GPT-5.3-Codex-Spark",
  );
  assert.equal(limitModelName(limit("plain"), backends, "codex"), "Plain");
});

test("a model limit with no backend here keeps the provider's name for it", () => {
  assert.equal(limitModelName(limit("gpt-6-luna"), backends, "codex"), "gpt-6-luna");
});

test("a model family's limit is named by the provider's family name", () => {
  const claude = [{ account: "claude", model: "claude-fable-5-2", label: "Claude · Fable 5.2" }];
  const fable = { window: "week", model: "Fable", modelFamily: true };
  assert.equal(limitModelName(fable, claude, "claude"), "Fable");
});

test("an account-wide limit has no model name", () => {
  assert.equal(limitModelName(limit(), backends, "codex"), null);
});

const setUp = [
  { account: "claude", available: true },
  { account: "copilot", available: true },
  { account: "paused", available: true },
  { account: "blocked", available: true },
  { account: "openai", available: false },
];

const account = (id: string, headroom: number, cooldown?: string) => ({
  id,
  headroom,
  cooldownUntil: cooldown ? Date.now() + 60_000 : null,
  cooldownReason: cooldown ?? null,
});

test("the usage panel shows set-up accounts with usage left and drops ones not set up", () => {
  const accounts = [
    account("claude", 0.6),
    account("copilot", 0),
    account("paused", 0.9, "Paused by you"),
    account("blocked", 0.5, "Rate limited by the provider"),
    account("openai", 1),
    account("unlisted", 1),
  ];
  const { shown, usedUp } = usageGroups(accounts, setUp);
  assert.deepEqual(
    shown.map((entry) => entry.id),
    ["claude", "paused"],
  );
  assert.deepEqual(
    usedUp.map((entry) => entry.id),
    ["copilot", "blocked"],
  );
});

test("backend groups with nothing ready are left out", () => {
  const groups = [
    { account: { id: "a" }, backends: [{ ready: false }, { ready: true }] },
    { account: { id: "b" }, backends: [{ ready: false }, { ready: false }] },
  ];
  assert.deepEqual(
    readyGroups(groups).map((group) => group.account.id),
    ["a"],
  );
});

const open = { id: "agy", cooldownUntil: null };
const stopped = { id: "agy", cooldownUntil: 2_000 };
const paused = { account: "agy", available: true, ready: false, pausedUntil: 1_000 };

test("a model counts as paused alone only when its own pause is what stops it", () => {
  assert.equal(isModelPaused(paused, open), true);
  assert.equal(isModelPaused({ ...paused, pausedUntil: null }, open), false);
  assert.equal(isModelPaused({ ...paused, available: false }, open), false);
  assert.equal(isModelPaused(paused, stopped), false);
});

test("an account has a paused model only when the model is its own", () => {
  const other = { ...paused, account: "other" };
  assert.equal(hasPausedModel(open, [other, paused]), true);
  assert.equal(hasPausedModel(open, [other, { ...paused, pausedUntil: null }]), false);
});

const roomy = { ...open, headroom: 1 };
const ready = { ...paused, ready: true, pausedUntil: null };

test("an account whose set-up models are all paused says so, not that it's available", () => {
  const later = { ...paused, pausedUntil: 5_000 };
  assert.deepEqual(accountStatus(roomy, [later, paused]), ["critical", "Models paused"]);
  assert.equal(modelsPausedUntil(roomy, [later, paused]), 1_000, "when the first pause ends");
});

test("an account with a model ready beside paused ones still reads as available", () => {
  assert.deepEqual(accountStatus(roomy, [paused, ready]), ["good", "Available"]);
  assert.deepEqual(accountStatus({ ...roomy, headroom: 0.1 }, [paused, ready]), [
    "warning",
    "Running low",
  ]);
  assert.equal(modelsPausedUntil(roomy, [paused, ready]), null);
});

test("only the account's own set-up models decide whether its models are paused", () => {
  const notSetUp = { ...paused, available: false, pausedUntil: null };
  const elsewhere = { ...ready, account: "other" };
  assert.deepEqual(accountStatus(roomy, [paused, notSetUp, elsewhere]), [
    "critical",
    "Models paused",
  ]);
  // With nothing set up there is nothing to resume, even if a pause is still on record.
  assert.deepEqual(accountStatus(roomy, [{ ...paused, available: false }, elsewhere]), [
    "off",
    "Not set up",
  ]);
  assert.deepEqual(accountStatus(roomy, []), ["off", "Not set up"]);
});

test("an account isn't available when its models are either paused or at their own limit", () => {
  const atOwnLimit = { ...ready, ready: false };
  assert.deepEqual(accountStatus(roomy, [paused, atOwnLimit]), ["critical", "Models paused"]);
});

test("an account's own pause or used-up limit is shown over its models' pauses", () => {
  const yours = { ...roomy, cooldownUntil: 2_000, cooldownReason: "Paused by you" };
  const blocked = { ...yours, cooldownReason: "Provider limit reached" };
  const spent = { ...roomy, headroom: 0 };
  assert.deepEqual(accountStatus(yours, [paused]), ["critical", "Paused"]);
  assert.deepEqual(accountStatus(blocked, [paused]), ["critical", "Blocked"]);
  assert.deepEqual(accountStatus(spent, [paused]), ["critical", "Limit reached"]);
  for (const account of [yours, blocked, spent]) {
    assert.equal(modelsPausedUntil(account, [paused]), null);
  }
});

const spending = { ...roomy, headroom: 0, credits: "spending", liveError: null };

test("an account spending credits stays in view and says so, unless it's paused", () => {
  assert.deepEqual(accountStatus(spending, [ready]), ["warning", "Spending credits"]);
  assert.match(creditNote(spending) ?? "", /prompts sent here spend credits/);
  assert.deepEqual(usageGroups([spending], [ready]), { shown: [spending], usedUp: [] });
  const yours = { ...spending, cooldownUntil: 2_000, cooldownReason: "Paused by you" };
  assert.deepEqual(accountStatus(yours, [ready]), ["critical", "Paused"]);
  assert.equal(creditNote(yours), null);
  assert.deepEqual(accountStatus(spending, [paused]), ["critical", "Models paused"]);
  for (const credits of ["off", "standby"]) {
    const stopped = { ...spending, credits };
    assert.deepEqual(accountStatus(stopped, [ready]), ["critical", "Limit reached"]);
    assert.deepEqual(usageGroups([stopped], [ready]), { shown: [], usedUp: [stopped] });
    assert.equal(creditNote(stopped), null);
  }
});

test("an account stopped because its usage is unread says so, and stays in view", () => {
  const unread = { ...roomy, headroom: 0, credits: "off", stop: "unread", planBackAt: null };
  assert.deepEqual(accountStatus(unread, [ready]), ["critical", "Usage not read"]);
  assert.deepEqual(usageGroups([unread], [ready]), { shown: [unread], usedUp: [] });
  assert.equal(
    stopNote(unread),
    "Not used until its usage is read: if the plan is used up, prompts would spend credits. To allow that, set spendCredits: true in the config.",
  );
});

test("an account stopped because its last reading is too old says so, and stays in view", () => {
  const stale = { ...roomy, headroom: 0, credits: "off", stop: "stale", planBackAt: null };
  assert.deepEqual(accountStatus(stale, [ready]), ["critical", "Usage too old"]);
  assert.deepEqual(usageGroups([stale], [ready]), { shown: [stale], usedUp: [] });
  assert.equal(
    stopNote(stale),
    "Not used until its usage is read again: the last reading is over an hour old, so the plan may be used up by now and prompts would spend credits. To allow that, set spendCredits: true in the config.",
  );
});

test("an account stopped on an older reading says when its plan was used up and is back", () => {
  const usedUp = { ...roomy, headroom: 0, credits: "off", stop: "used-up", planBackAt: null };
  assert.deepEqual(accountStatus(usedUp, [ready]), ["critical", "Limit reached"]);
  assert.equal(
    stopNote(usedUp),
    "Its plan was used up when last read, so it's not used until its usage can be read again.",
  );
  assert.equal(
    stopNote({ ...usedUp, planBackAt: 5_000 }, () => "3 h"),
    "Its plan was used up when last read, so it's not used until that resets in 3 h or a read shows usage left.",
  );
  assert.equal(stopNote({ ...usedUp, stop: null }), null);
});

test("limits that reset since the last read are named as having no numbers", () => {
  const nameLimit = (entry: { window: string }) => entry.window;
  const resetLimits = [{ window: "5h" }, { window: "week" }];
  assert.equal(
    resetNote({ resetLimits }, nameLimit),
    "Reset since the last read, so no numbers until the next one: 5h, week.",
  );
  assert.equal(resetNote({ resetLimits: [] }, nameLimit), null);
  assert.equal(resetNote({}, nameLimit), null);
});

test("a credit balance is labelled by what routing does with it", () => {
  const standby = { ...roomy, credits: "standby", liveError: null };
  assert.equal(
    creditBalanceLabel({ ...standby, credits: "off" }),
    "Credit balance, not used for routing",
  );
  assert.equal(creditBalanceLabel(standby), "Credit balance, used once the plan runs out");
  assert.equal(creditBalanceLabel(spending), "Credit balance, in use: the plan is used up");
  // A pause wins, so nothing is being spent meanwhile.
  assert.equal(
    creditBalanceLabel({ ...spending, cooldownUntil: 2_000 }),
    creditBalanceLabel(standby),
  );
  assert.equal(
    creditBalanceLabel({ ...standby, headroom: 0, liveError: "OpenAI returned HTTP 500" }),
    "Credit balance, not used until it can be read again",
  );
});

test("a group whose only model is paused stays listed, so the model can be resumed", () => {
  const groups = [
    { account: open, backends: [paused] },
    { account: stopped, backends: [paused] },
  ];
  assert.deepEqual(readyGroups(groups), [groups[0]]);
});

test("a group whose only model its local server lacks stays listed, so it can be checked again", () => {
  const groups = [
    { account: open, backends: [{ ready: false, localModelMissing: true }] },
    { account: open, backends: [{ ready: false, localModelMissing: false }] },
  ];
  assert.deepEqual(readyGroups(groups), [groups[0]]);
});

test("a budget says how many calls it can't give the full cost of", () => {
  assert.equal(costGapNote({ unknown: 0, partial: 0 }), null);
  assert.equal(costGapNote(undefined), null);
  assert.equal(
    costGapNote({ unknown: 10, partial: 0 }),
    "10 calls with unknown cost, cut off before the provider reported it. You may have spent more than shown.",
  );
  assert.match(
    costGapNote({ unknown: 1, partial: 2 }) ?? "",
    /^1 call with unknown cost.* 2 calls counted in part/,
  );
});

test("a Claude API backend's credential is named by its key's variable or its profile", () => {
  assert.equal(
    credentialNote({ type: "api-key", env: "ANTHROPIC_API_KEY" }),
    "API key: ANTHROPIC_API_KEY",
  );
  assert.equal(credentialNote({ type: "sign-in", profile: "work" }), "ant sign-in: work");
});

test("a backend with no credential to name gets no note", () => {
  assert.equal(credentialNote(null), null);
});

test("an account is named with the plan its provider reports, as written when it's new", () => {
  const codex = { label: "ChatGPT (Codex)", liveSource: "codex" };
  assert.equal(accountName({ ...codex, plan: "plus" }), "ChatGPT (Codex) · Plus plan");
  assert.equal(
    accountName({ ...codex, plan: "constructor" }),
    "ChatGPT (Codex) · constructor plan",
  );
  assert.equal(accountName({ ...codex, plan: null }), "ChatGPT (Codex)");
});

test("Copilot and Claude accounts are named with the plan each provider reports", () => {
  const copilot = { label: "GitHub Copilot", liveSource: "copilot" };
  // GitHub sends "individual" for Pro, for students and for an account with no plan alike.
  assert.equal(accountName({ ...copilot, plan: "individual" }), "GitHub Copilot · Individual plan");
  assert.equal(
    accountName({ ...copilot, plan: "individual_edu" }),
    "GitHub Copilot · Student plan",
  );
  assert.equal(accountName({ ...copilot, plan: "individual_max" }), "GitHub Copilot · Max plan");
  assert.equal(accountName({ ...copilot, plan: "individual_pro" }), "GitHub Copilot · Pro+ plan");
  assert.equal(accountName({ ...copilot, plan: "enterprise" }), "GitHub Copilot · Enterprise plan");
  assert.equal(
    accountName({ ...copilot, plan: "student_2027" }),
    "GitHub Copilot · student_2027 plan",
  );
  assert.equal(accountName({ ...copilot, plan: null }), "GitHub Copilot");

  const claude = { label: "Claude", liveSource: "claude" };
  assert.equal(accountName({ ...claude, plan: "max" }), "Claude · Max plan");
  assert.equal(accountName({ ...claude, plan: "pro" }), "Claude · Pro plan");
  assert.equal(accountName({ ...claude, plan: "max_ultra" }), "Claude · max_ultra plan");
  assert.equal(accountName({ ...claude, plan: null }), "Claude");
});

test("one provider's plan names never rename another provider's plan", () => {
  // "individual" is GitHub's name; from any other source it stays as written.
  assert.equal(
    accountName({ label: "Claude", liveSource: "claude", plan: "individual" }),
    "Claude · individual plan",
  );
  assert.equal(
    accountName({ label: "Mystery", liveSource: null, plan: "plus" }),
    "Mystery · plus plan",
  );
});
