import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildDecisionPrompt,
  buildDecisionQuestions,
  canHandle,
  canWorkInFolder,
  classify,
  DECISION_SHORTLIST,
  earlierDigest,
  estimateComplexity,
  excerpt,
  fallbackOrder,
  inputModes,
  parseDecisionAnswers,
  parseVerdict,
  rankCandidates,
} from "../src/router.ts";
import type { Backend } from "../src/types.ts";
import { makeAccount, makeBackend } from "./helpers.ts";

test("classify recognizes common task types", () => {
  assert.equal(classify("Write a Python function to parse dates"), "code");
  assert.equal(classify("Draft an email to my landlord"), "writing");
  assert.equal(classify("Summarize this article"), "summarize");
  assert.equal(classify("Generate an image of a red fox"), "image-gen");
  assert.equal(classify("hello there"), "chat");
  assert.equal(classify("what is this?", ["vision"]), "vision");
});

test("inputModes maps attachments to required capabilities", () => {
  const modes = inputModes([
    { name: "a.png", mime: "image/png", data: "" },
    { name: "b.pdf", mime: "application/pdf", data: "" },
    { name: "c.mp3", mime: "audio/mpeg", data: "" },
  ]);
  assert.deepEqual(modes.sort(), ["audio", "document", "vision"]);
});

test("canHandle requires both the task and every input mode", () => {
  const textOnly = makeBackend({ id: "text" });
  const vision = makeBackend({ id: "vision", skills: { code: 8, vision: 8 } });
  assert.equal(canHandle(textOnly, "code", ["vision"]), false);
  assert.equal(canHandle(vision, "code", ["vision"]), true);
});

test("complexity grows with length and hard topics", () => {
  assert.equal(estimateComplexity("hi"), 1);
  assert.equal(estimateComplexity(`${"word ".repeat(30)}`), 2);
  assert.equal(estimateComplexity(`Migrate this production service ${"word ".repeat(30)}`), 3);
});

test("ranking prefers the stronger model when quota is equal", () => {
  const account = makeAccount("main");
  const strong = makeBackend({ id: "strong", skills: { code: 10 } });
  const weak = makeBackend({ id: "weak", skills: { code: 4 } });
  const ranked = rankCandidates(
    [
      { backend: weak, account, headroom: 1 },
      { backend: strong, account, headroom: 1 },
    ],
    "code",
    "balanced",
    2,
    0.05,
  );
  assert.equal(ranked[0]?.id, "strong");
});

test("low quota pushes a stronger model behind one with headroom", () => {
  const account = makeAccount("main");
  const strong = makeBackend({ id: "strong", skills: { code: 10 } });
  const steady = makeBackend({ id: "steady", skills: { code: 8 } });
  const ranked = rankCandidates(
    [
      { backend: strong, account, headroom: 0.08 },
      { backend: steady, account, headroom: 0.9 },
    ],
    "code",
    "balanced",
    2,
    0.05,
  );
  assert.equal(ranked[0]?.id, "steady");
});

test("accounts under the reserve always sort last", () => {
  const account = makeAccount("main");
  const reserved = makeBackend({ id: "reserved", skills: { code: 10 }, bias: 1 });
  const healthy = makeBackend({ id: "healthy", skills: { code: 3 } });
  const ranked = rankCandidates(
    [
      { backend: reserved, account, headroom: 0.01 },
      { backend: healthy, account, headroom: 0.5 },
    ],
    "code",
    "quality",
    3,
    0.05,
  );
  assert.deepEqual(
    ranked.map((candidate) => candidate.id),
    ["healthy", "reserved"],
  );
});

test("a small task may use a strong account running low, a large task saves it", () => {
  const strong = makeBackend({ id: "strong", account: "low", skills: { code: 10 } });
  const steady = makeBackend({ id: "steady", account: "full", skills: { code: 6 } });
  const top = (complexity: 1 | 2 | 3, agent = false) =>
    rankCandidates(
      [
        { backend: strong, account: makeAccount("low"), headroom: 0.3 },
        { backend: steady, account: makeAccount("full"), headroom: 0.9 },
      ],
      "code",
      "balanced",
      complexity,
      0.05,
      agent,
    )[0]?.id;
  assert.equal(top(1), "strong");
  assert.equal(top(3), "steady");
  // Agent work makes many model calls for one prompt, so it counts as a size larger.
  assert.equal(top(2), "strong");
  assert.equal(top(2, true), "steady");
});

test("an account with no usage numbers is ranked as available but marked unknown", () => {
  const backend = makeBackend({ id: "agy", skills: { code: 8 } });
  const [candidate] = rankCandidates(
    [{ backend, account: makeAccount("main"), headroom: 1, quotaKnown: false }],
    "code",
    "balanced",
    2,
    0.05,
  );
  assert.equal(candidate?.headroom, 1);
  assert.equal(candidate?.quotaKnown, false);
});

test("fallbacks try each other account's best first, and accounts under the reserve last", () => {
  const candidate = (id: string, account: string, headroom = 1) => ({
    id,
    label: id,
    account,
    score: 0,
    skill: 0,
    headroom,
    quotaKnown: true,
    costClass: "subscription" as const,
  });
  const ranked = [
    candidate("a1", "a"),
    candidate("a2", "a"),
    candidate("b1", "b"),
    candidate("b2", "b"),
    candidate("c1", "c"),
    candidate("low1", "low", 0.01),
    candidate("low2", "low", 0.01),
  ];
  assert.deepEqual(fallbackOrder(ranked, "a1", 0.05), ["b1", "c1", "a2", "b2", "low1", "low2"]);
  assert.deepEqual(fallbackOrder(ranked, "b2", 0.05), ["a1", "c1", "a2", "b1", "low1", "low2"]);
});

test("the cheap priority favors a free model over a metered one", () => {
  const free = makeAccount("free", { kind: "free" });
  const paid = makeAccount("paid", { kind: "api" });
  const freeBackend = makeBackend({ id: "free", account: "free", skills: { chat: 6 } });
  const paidBackend = makeBackend({
    id: "paid",
    account: "paid",
    skills: { chat: 9 },
    price: { input: 4, output: 20 },
  });
  const ranked = rankCandidates(
    [
      { backend: paidBackend, account: paid, headroom: 1 },
      { backend: freeBackend, account: free, headroom: 1 },
    ],
    "chat",
    "cheap",
    1,
    0.05,
  );
  assert.equal(ranked[0]?.id, "free");
});

test("parseVerdict accepts wrapped JSON and rejects invalid replies", () => {
  const good = parseVerdict(
    'Sure:\n```json\n{"task":"code","complexity":2,"backend":"a","reason":"fits"}\n```',
  );
  assert.deepEqual(good, { task: "code", complexity: 2, backend: "a", reason: "fits" });
  assert.equal(parseVerdict("no json here"), null);
  assert.equal(parseVerdict('{"task":"nope","complexity":2,"backend":"a"}'), null);
  assert.equal(parseVerdict('{"task":"code","complexity":9,"backend":"a"}'), null);
  assert.equal(parseVerdict('{"task":"code","complexity":2}'), null);
});

test("the decision prompt lists only the top candidates, best first", () => {
  const backends = Array.from({ length: 40 }, (_, index) =>
    makeBackend({ id: `b${index}`, skills: { chat: 10 - (index % 10) } }),
  );
  const ranked = rankCandidates(
    backends.map((backend) => ({ backend, account: makeAccount("main"), headroom: 1 })),
    "chat",
    "balanced",
    2,
    0.05,
  );
  const prompt = buildDecisionPrompt(
    { request: "hi" },
    ranked,
    new Map(backends.map((b) => [b.id, b])),
    "balanced",
  );
  const rows = prompt.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(rows.length, DECISION_SHORTLIST);
  assert.ok(rows[0]?.startsWith(`- ${ranked[0]?.id} |`));
});

test("the decision model's options are this app's own candidates", () => {
  const backends = [
    makeBackend({ id: "cheap", label: "Cheap", skills: { code: 5 } }),
    makeBackend({ id: "strong", label: "Strong", skills: { code: 10 } }),
  ];
  const ranked = rankCandidates(
    backends.map((backend) => ({ backend, account: makeAccount("main"), headroom: 0.4 })),
    "code",
    "balanced",
    2,
    0.05,
  );
  const request = buildDecisionQuestions(
    { request: "x".repeat(5000) },
    ranked,
    new Map(backends.map((backend) => [backend.id, backend])),
    "cheap",
  );
  const questions = request.questions as Record<string, { type: string; criteria: unknown }>;
  assert.deepEqual(Object.keys(questions.backend?.criteria as object).sort(), ["cheap", "strong"]);
  assert.match(
    (questions.backend?.criteria as Record<string, string>).strong ?? "",
    /Strong: .*40% quota left.*code 10/,
  );
  assert.equal(questions.task?.type, "choice");
  assert.ok(!("vision" in (questions.task?.criteria as object)));
  assert.equal(questions.complexity?.type, "score");
  assert.equal((request.state as { request: string }).request.length, 3000);
});

test("the decision model is told the task's size and which accounts report no usage", () => {
  const known = makeBackend({ id: "known", label: "Known", account: "a", skills: { code: 9 } });
  const unknown = makeBackend({
    id: "unknown",
    label: "Unknown",
    account: "b",
    skills: { code: 9 },
  });
  const ranked = rankCandidates(
    [
      { backend: known, account: makeAccount("a"), headroom: 0.4 },
      { backend: unknown, account: makeAccount("b"), headroom: 1, quotaKnown: false },
    ],
    "code",
    "balanced",
    2,
    0.05,
  );
  const backends = new Map([known, unknown].map((backend) => [backend.id, backend]));

  const typed = buildDecisionQuestions(
    { request: "Add a login form" },
    ranked,
    backends,
    "balanced",
    true,
  );
  const question = (typed.questions as Record<string, { instructions: string; criteria: object }>)
    .backend;
  const options = question?.criteria as Record<string, string>;
  assert.match(options.known ?? "", /40% quota left/);
  assert.match(options.unknown ?? "", /usage not reported/);
  assert.doesNotMatch(options.unknown ?? "", /100%/);
  assert.match(question?.instructions ?? "", /big task .* plenty of quota left/);
  assert.match(question?.instructions ?? "", /This prompt is agent work in a folder/);
  assert.doesNotMatch(
    (
      buildDecisionQuestions({ request: "hi" }, ranked, backends, "balanced").questions as Record<
        string,
        { instructions: string }
      >
    ).backend?.instructions ?? "",
    /agent work in a folder\./,
  );

  const prompt = buildDecisionPrompt(
    { request: "Add a login form" },
    ranked,
    backends,
    "balanced",
    true,
  );
  assert.match(prompt, /- unknown \| subscription \| quota not reported \|/);
  assert.match(prompt, /- known \| subscription \| quota left 40% \|/);
  assert.match(prompt, /This prompt is agent work in a folder/);
});

test("excerpt keeps the start and end of long text within its budget", () => {
  assert.equal(excerpt("  short  ", 100), "short");
  const long = `START ${"x".repeat(5000)} END`;
  const cut = excerpt(long, 300);
  assert.ok(cut.length <= 300);
  assert.ok(cut.startsWith("START"));
  assert.ok(cut.endsWith("END"));
  assert.match(cut, /\[…\]/);
});

test("the earlier conversation digest keeps the newest turns within budget", () => {
  const messages = Array.from({ length: 30 }, (_, index) => ({
    role: index % 2 ? ("assistant" as const) : ("user" as const),
    content: `turn ${index} ${"y".repeat(400)}`,
  }));
  const digest = earlierDigest(messages, 1500);
  assert.ok(digest.length <= 1600);
  assert.match(digest, /^\(\d+ earlier messages left out\)/);
  assert.match(digest, /Assistant: turn 29 /);
  assert.doesNotMatch(digest, /turn 0 /);
  assert.equal(earlierDigest([]), "");
  assert.equal(earlierDigest([{ role: "user", content: "Hi\n\nthere" }]), "User: Hi there");
});

test("the decision model reads your words apart from a long library prompt and the conversation", () => {
  const backends = [makeBackend({ id: "a", skills: { code: 9 } }), makeBackend({ id: "b" })];
  const ranked = rankCandidates(
    backends.map((backend) => ({ backend, account: makeAccount("main"), headroom: 1 })),
    "code",
    "balanced",
    2,
    0.05,
  );
  const byId = new Map(backends.map((backend) => [backend.id, backend]));
  const input = {
    request: "Port the billing module to the new API",
    library: { name: "deep-review", text: `Be thorough. ${"rule ".repeat(2000)}` },
    earlier: [
      { role: "user" as const, content: "We're migrating the payments service" },
      { role: "assistant" as const, content: "Here's a migration plan" },
    ],
  };

  const state = buildDecisionQuestions(input, ranked, byId, "balanced").state as {
    request: string;
    libraryPrompt: { name: string; text: string };
    earlierConversation: string;
  };
  assert.equal(state.request, "Port the billing module to the new API");
  assert.equal(state.libraryPrompt.name, "deep-review");
  assert.ok(state.libraryPrompt.text.startsWith("Be thorough."));
  assert.ok(state.libraryPrompt.text.length <= 1500);
  assert.equal(
    state.earlierConversation,
    "User: We're migrating the payments service\nAssistant: Here's a migration plan",
  );

  const prompt = buildDecisionPrompt(input, ranked, byId, "balanced");
  assert.match(prompt, /<user_prompt>\nPort the billing module to the new API\n<\/user_prompt>/);
  assert.match(prompt, /"deep-review" from their prompt library:\n<library_prompt>\nBe thorough/);
  assert.match(prompt, /<earlier_conversation>\nUser: We're migrating/);

  // A library prompt sent on its own is the request, and nothing extra is added for a new chat.
  const alone = buildDecisionQuestions(
    { request: "  ", library: { name: "standup", text: "Write my standup" } },
    ranked,
    byId,
    "balanced",
  ).state;
  assert.deepEqual(alone, {
    request: "Write my standup",
    libraryPrompt: { name: "standup" },
    work: "chat",
  });
  assert.match(
    buildDecisionPrompt(
      { request: "", library: { name: "standup", text: "Write my standup" } },
      ranked,
      byId,
      "balanced",
    ),
    /<user_prompt>\nWrite my standup\n<\/user_prompt>\nThe prompt is "standup" from the user's prompt library\./,
  );
});

test("parseDecisionAnswers reads typed answers and rejects refusals", () => {
  const answers = (backend: unknown, task: unknown = { type: "choice", choice: "code" }) =>
    JSON.stringify({ backend, task, complexity: { type: "score", score: 1.84 } });
  assert.deepEqual(
    parseDecisionAnswers(answers({ type: "choice", choice: "strong", confidence: 0.62 })),
    {
      task: "code",
      complexity: 3,
      backend: "strong",
      reason: "Decision model is 62% confident in this pick",
    },
  );
  assert.equal(parseDecisionAnswers(answers({ type: "refusal" })), null);
  assert.equal(
    parseDecisionAnswers(
      answers({ type: "choice", choice: "a" }, { type: "choice", choice: "vision" }),
    ),
    null,
  );
  assert.equal(parseDecisionAnswers("not json"), null);
});

test("every CLI backend can work in a folder, and no API backend can", () => {
  const agent = (adapter: Backend["adapter"]) => canWorkInFolder(makeBackend({ id: "b", adapter }));
  for (const adapter of ["claude-cli", "copilot", "codex", "agy"] as const) {
    assert.equal(agent(adapter), true, adapter);
  }
  for (const adapter of ["openai", "gemini", "anthropic", "decisions"] as const) {
    assert.equal(agent(adapter), false, adapter);
  }
});
