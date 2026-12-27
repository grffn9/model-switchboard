import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blendPick,
  buildDecisionPrompt,
  buildDecisionQuestions,
  canHandle,
  canWorkInFolder,
  classify,
  classifyAsText,
  classifyFor,
  DECISION_SHORTLIST,
  earlierDigest,
  estimateComplexity,
  excerpt,
  fallbackOrder,
  inputModes,
  optionGuides,
  parseDecisionAnswers,
  parseVerdict,
  priceText,
  rankCandidates,
} from "../src/router.ts";
import type { OptionGuide } from "../src/router.ts";
import type { Effort } from "model-backends";
import type { Account, Candidate, Priority, RoutedBackend } from "../src/types.ts";
import { makeAccount, makeBackend } from "./helpers.ts";

test("classify recognizes common task types", () => {
  assert.equal(classify("Write a Python function to parse dates"), "code");
  assert.equal(classify("Draft an email to my landlord"), "writing");
  assert.equal(classify("Summarize this article"), "summarize");
  assert.equal(classify("Generate an image of a red fox"), "image-gen");
  assert.equal(classify("hello there"), "chat");
  assert.equal(classify("what is this?", ["vision"]), "vision");
});

test("a prompt that only mentions an image isn't guessed as image generation", () => {
  const prompts = [
    "How do I make a Docker image smaller?",
    "Create a function that resizes an image in Python",
    "Make the icon in my navbar line up with the text",
    "Design a database schema for a photo sharing app",
    "Create a Docker image for my Node app",
    "Create an image from this Dockerfile",
    "Make a photo app",
    "Design a photo-sharing app",
    "Create a logo upload endpoint",
    "Create an icon button",
    "Create an image gallery in React",
    "Create image.png from the data",
    "Create a table with an image column",
    "Create a blog post about a photo",
    "Make an image responsive",
    "Make my logo smaller on mobile",
    "Make sure each icon is aligned",
    "Render the image in the header",
    "Render an image with React",
    "Draw the image on the canvas",
    "Generate alt text for this image",
    "Generate an image in Python with Pillow",
    "Write a script to generate an image of a graph",
    "My app should generate an image but it crashes",
    "When I create an image it fails with a 403",
    "How do I create a logo for my bakery?",
  ];
  assert.deepEqual(
    prompts.filter((prompt) => classify(prompt) === "image-gen"),
    [],
  );
  assert.equal(classify("Create a function that resizes an image in Python"), "code");
  assert.equal(classify("How do I make a Docker image smaller?"), "chat");
});

test("a prompt that asks for an image is guessed as image generation", () => {
  const prompts = [
    "Draw a logo for a bakery",
    "Draw me a picture of a cat",
    "Draw the logo for my bakery",
    "Draw a cat in the style of a vintage poster",
    "Make a picture of a sunset",
    "Make me a logo",
    "Make my bakery a logo",
    "Make a birthday poster",
    "Generate an image of a python snake coiled on a rock",
    "Generate a photo-realistic image of a city at night",
    "Create an image: a red fox in snow",
    "Create a black and white photo of a lighthouse",
    "Create an illustration showing a robot writing code",
    "Create a poster for our React conference",
    "Design a flat, modern logo for my startup",
    "Design a logo for a photo sharing app",
    "Design an icon set for a weather app",
    "Can you make an icon of a coffee cup?",
    "I want you to draw a picture my daughter will like",
    "How are you? Draw a logo for a bakery",
  ];
  assert.deepEqual(
    prompts.filter((prompt) => classify(prompt) !== "image-gen"),
    [],
  );
});

test("classifyAsText guesses a task for an image request as if no image were asked for", () => {
  assert.equal(classifyAsText("Draw a logo for a bakery"), "chat");
  assert.equal(classifyAsText("Draw a logo for a bakery", ["vision"]), "vision");
  assert.equal(classifyAsText("Draw a logo for my SQL course"), "code");
});

test("classifyFor keeps the guess a picked model can do, or takes the likeliest task it can", () => {
  const writer = makeBackend({ id: "writer" });
  const painter = makeBackend({ id: "painter", skills: { "image-gen": 9 } });
  const both = makeBackend({ id: "both", skills: { chat: 7, "image-gen": 5 } });
  const listed = makeBackend({ id: "listed", skills: {}, fromProvider: true });
  const draw = "Write a Python function to create an image";
  assert.equal(classifyFor(writer, "Fix this bug"), "code");
  assert.equal(classifyFor(writer, "Generate an image of a red fox"), "chat");
  assert.equal(classifyFor(writer, draw), "code");
  assert.equal(classifyFor(listed, draw), "code");
  assert.equal(classifyFor(both, draw), "chat");
  assert.equal(classifyFor(both, "Generate an image of a red fox"), "image-gen");
  assert.equal(classifyFor(painter, "Fix this bug"), "image-gen");
  assert.equal(classifyFor(painter, "hello there"), "image-gen");
  // With no scores at all there is nothing it can do, so the guess stands.
  assert.equal(classifyFor(makeBackend({ id: "decider", skills: {} }), "hello there"), "chat");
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
    listPrice: null,
    effort: null,
    benchmark: null,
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
  const strong = (questions.backend?.criteria as Record<string, OptionGuide>).strong;
  assert.equal(strong?.backend, "Strong");
  assert.equal(strong?.quota, "40% quota left");
  assert.match(strong?.strengths ?? "", /code 10/);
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
  const options = question?.criteria as Record<string, OptionGuide>;
  assert.match(options.known?.quota ?? "", /40% quota left/);
  assert.match(options.unknown?.quota ?? "", /usage not reported/);
  assert.doesNotMatch(JSON.stringify(options.unknown), /100%/);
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
  assert.match(prompt, /- unknown \| subscription \| price unknown \| quota not reported \|/);
  assert.match(prompt, /- known \| subscription \| price unknown \| quota left 40% \|/);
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
  const agent = (adapter: RoutedBackend["adapter"]) =>
    canWorkInFolder(makeBackend({ id: "b", adapter }));
  for (const adapter of ["claude-cli", "copilot", "codex", "agy"] as const) {
    assert.equal(agent(adapter), true, adapter);
  }
  for (const adapter of ["openai", "gemini", "anthropic", "decisions"] as const) {
    assert.equal(agent(adapter), false, adapter);
  }
});

test("a subscription's heavier models score lower on cost, an unpriced one in between", () => {
  const same = { skills: { code: 10 }, speed: 4 };
  const heavy = makeBackend({ id: "heavy", ...same });
  const light = makeBackend({ id: "light", ...same });
  const unpriced = makeBackend({ id: "unpriced", ...same });
  const account = makeAccount("main");
  const ranked = rankCandidates(
    [
      { backend: heavy, account, headroom: 0.5, listPrice: { input: 10, output: 50 } },
      { backend: unpriced, account, headroom: 0.5, listPrice: null },
      { backend: light, account, headroom: 0.5, listPrice: { input: 2, output: 10 } },
    ],
    "code",
    "balanced",
    2,
    0.05,
  );
  assert.deepEqual(
    ranked.map((entry) => entry.id),
    ["light", "unpriced", "heavy"],
  );
  assert.deepEqual(ranked[2]?.listPrice, { input: 10, output: 50 });
  // Hard prompts weigh cost far less, so price barely moves them.
  const hard = rankCandidates(
    [
      { backend: heavy, account, headroom: 0.5, listPrice: { input: 10, output: 50 } },
      { backend: light, account, headroom: 0.5, listPrice: { input: 4, output: 20 } },
    ],
    "code",
    "balanced",
    3,
    0.05,
  );
  const gap = (hard[0]?.score ?? 0) - (hard[1]?.score ?? 0);
  assert.ok(gap > 0 && gap < 0.02, `gap ${gap}`);
});

/** A shortlist candidate for the option guide and blend tests. */
function candidate(id: string, score: number, listPrice: Candidate["listPrice"]): Candidate {
  return {
    id,
    label: `Label ${id}`,
    account: "main",
    score,
    skill: 9,
    headroom: 0.5,
    quotaKnown: true,
    costClass: "subscription",
    listPrice,
    effort: null,
    benchmark: null,
  };
}

test("option guides set heavy, light and outclassed models apart", () => {
  const backends = new Map(
    [
      makeBackend({ id: "top", skills: { code: 10, chat: 9 } }),
      makeBackend({ id: "older-top", skills: { code: 9, chat: 9 } }),
      makeBackend({ id: "mid", skills: { code: 10, chat: 9 } }),
      makeBackend({ id: "mini", skills: { code: 6, chat: 7 } }),
      makeBackend({ id: "unpriced", skills: { code: 8 } }),
    ].map((backend) => [backend.id, backend]),
  );
  const guides = optionGuides(
    [
      candidate("mid", 0.6, { input: 4, output: 20 }),
      candidate("top", 0.55, { input: 8, output: 40 }),
      candidate("older-top", 0.54, { input: 10, output: 50 }),
      candidate("mini", 0.5, { input: 0.1, output: 0.5 }),
      candidate("unpriced", 0.4, null),
    ],
    backends,
  );
  const older = guides.get("older-top");
  assert.match(
    older?.cost ?? "",
    /list price \$10 in \/ \$50 out per million tokens, about \d\.\d× the typical option here/,
  );
  assert.match(older?.use_for ?? "", /hardest prompts/);
  // A cheaper model as strong on every task is named, the best-scored one first.
  const outclassed = "routine prompts: Label mid is as strong on every task for less";
  assert.equal(older?.not_for, outclassed);
  assert.equal(guides.get("top")?.not_for, outclassed);
  assert.equal(guides.get("mid")?.use_for, "everyday prompts of moderate difficulty");
  assert.equal(guides.get("mid")?.not_for, undefined);
  assert.match(
    guides.get("mini")?.cost ?? "",
    /\$0\.1 in \/ \$0\.5 out per million tokens, under a tenth of the typical option here/,
  );
  assert.equal(guides.get("mini")?.use_for, "simple and routine prompts");
  assert.match(guides.get("unpriced")?.cost ?? "", /list price not known/);
  assert.equal(guides.get("unpriced")?.use_for, "prompts that match its strengths");
  assert.equal(
    priceText({ input: 0.075, output: 0.3 }),
    "list price $0.075 in / $0.3 out per million tokens",
  );
});

test("the chat decision prompt lists each candidate's list price", () => {
  const a = makeBackend({ id: "a" });
  const b = makeBackend({ id: "b" });
  const account = makeAccount("main");
  const ranked = rankCandidates(
    [
      { backend: a, account, headroom: 1, listPrice: { input: 4, output: 20 } },
      { backend: b, account, headroom: 1 },
    ],
    "chat",
    "balanced",
    2,
    0.05,
  );
  const backends = new Map([a, b].map((backend) => [backend.id, backend]));
  const prompt = buildDecisionPrompt({ request: "hi" }, ranked, backends, "balanced");
  assert.match(prompt, /- a \| subscription \| \$4\/\$20 \|/);
  assert.match(prompt, /- b \| subscription \| price unknown \|/);
  assert.match(prompt, /pick the lighter one/);
});

test("parseDecisionAnswers keeps the full probabilities with the confidence", () => {
  const verdict = parseDecisionAnswers(
    JSON.stringify({
      backend: {
        type: "choice",
        choice: "b",
        confidence: 0.1,
        probabilities: { a: 0.45, b: 0.55, c: "x" },
      },
      task: { type: "choice", choice: "code" },
      complexity: { type: "score", score: 1 },
    }),
  );
  assert.equal(verdict?.confidence, 0.1);
  assert.deepEqual(verdict?.probabilities, { a: 0.45, b: 0.55 });
});

test("blendPick follows a sure decision model, and the scores when it is unsure", () => {
  const pool = [
    candidate("top", 0.6, null),
    candidate("second", 0.55, null),
    candidate("third", 0.5, null),
  ];
  assert.equal(blendPick(pool, { top: 0.3, second: 0.4, third: 0.3 }, 0.1).id, "top");
  assert.equal(blendPick(pool, { top: 0.02, second: 0.96, third: 0.02 }, 0.94).id, "second");
  // Options it gave no probability, such as ones a re-rank added, count as zero.
  assert.equal(blendPick(pool, { gone: 1 }, 0.9).id, "top");
  assert.equal(blendPick(pool, { third: 1 }, 0.9).id, "third");
});

const measured = (intelligence: number, speed: number) => ({
  name: `Measured ${intelligence}`,
  effort: "high" as const,
  intelligence,
  tokensPerSecond: speed * 20,
  speed,
});

test("a measured speed replaces the config's estimate in the score", () => {
  const account = makeAccount("main");
  const slow = makeBackend({ id: "slow", speed: 9 });
  const fast = makeBackend({ id: "fast", speed: 1 });
  const ranked = rankCandidates(
    [
      { backend: slow, account, headroom: 1, benchmark: measured(50, 1) },
      { backend: fast, account, headroom: 1, benchmark: measured(50, 9) },
    ],
    "chat",
    "fast",
    2,
    0.05,
  );
  assert.deepEqual(
    ranked.map((candidate) => candidate.id),
    ["fast", "slow"],
  );
  assert.deepEqual(ranked[0]?.benchmark, {
    name: "Measured 50",
    effort: "high",
    intelligence: 50,
    tokensPerSecond: 180,
  });
});

test("decision models read each candidate's benchmark and how to weigh it", () => {
  const account = makeAccount("main");
  const a = makeBackend({ id: "a" });
  const b = makeBackend({ id: "b" });
  const ranked = rankCandidates(
    [
      { backend: a, account, headroom: 1, benchmark: measured(62, 5) },
      { backend: b, account, headroom: 1 },
    ],
    "chat",
    "balanced",
    2,
    0.05,
  );
  const backends = new Map([a, b].map((backend) => [backend.id, backend]));
  const prompt = buildDecisionPrompt({ request: "hi" }, ranked, backends, "balanced", false, 65);
  assert.match(prompt, /- a \|.*\| Intelligence Index 62 at high effort, 100 output tokens\/s$/m);
  assert.match(prompt, /- b \|.*\| no benchmark$/m);
  assert.match(prompt, /the strongest model measured scores 65/);

  const { questions } = buildDecisionQuestions(
    { request: "hi" },
    ranked,
    backends,
    "balanced",
    false,
    65,
  );
  const backend = questions.backend as {
    instructions: string;
    criteria: Record<string, OptionGuide>;
  };
  assert.match(backend.instructions, /Artificial Analysis/);
  assert.equal(
    backend.criteria.a?.benchmark,
    "Intelligence Index 62 at high effort, 100 output tokens/s",
  );
  assert.equal(backend.criteria.b?.benchmark, undefined);
  assert.match(backend.criteria.a?.strengths ?? "", /estimated/);

  // With no benchmark anywhere, nothing is said about them.
  const plain = rankCandidates([{ backend: b, account, headroom: 1 }], "chat", "balanced", 2, 0.05);
  assert.doesNotMatch(
    buildDecisionPrompt({ request: "hi" }, plain, backends, "balanced"),
    /Artificial Analysis/,
  );
});

test("a cheaper model that measures weaker does not outclass a stronger one", () => {
  const backends = new Map(
    [
      makeBackend({ id: "strong", skills: { code: 9 } }),
      makeBackend({ id: "cheap", skills: { code: 9 } }),
    ].map((backend) => [backend.id, backend]),
  );
  const withIndex = (id: string, price: number, intelligence: number): Candidate => ({
    ...candidate(id, 0.5, { input: price, output: price * 5 }),
    benchmark: { name: id, effort: null, intelligence, tokensPerSecond: null },
  });
  const weaker = optionGuides([withIndex("strong", 10, 62), withIndex("cheap", 1, 40)], backends);
  assert.doesNotMatch(weaker.get("strong")?.not_for ?? "", /as strong on every task/);
  const asStrong = optionGuides([withIndex("strong", 10, 62), withIndex("cheap", 1, 62)], backends);
  assert.match(asStrong.get("strong")?.not_for ?? "", /Label cheap is as strong/);
});

/** Ranks two equally skilled, equally priced models: one takes low effort, one only high. */
function rankByEffort(priority: Priority, requested?: Effort | "auto", kind?: Account["kind"]) {
  const account = makeAccount("main", kind && { kind });
  const price = { input: 2, output: 10 };
  // Listed first, so it would win a tie.
  const deep = makeBackend({ id: "deep", efforts: ["high", "xhigh"], price });
  const light = makeBackend({ id: "light", efforts: ["low", "medium"], price });
  return rankCandidates(
    [deep, light].map((backend) => ({ backend, account, headroom: 1, listPrice: price })),
    "chat",
    priority,
    1,
    0.05,
    false,
    requested,
  );
}

test("of two equally skilled models, the one that runs at lower effort wins on speed and cost", () => {
  for (const kind of ["subscription", "api"] as const) {
    for (const priority of ["fast", "cheap"] as const) {
      const ranked = rankByEffort(priority, "auto", kind);
      assert.deepEqual(
        ranked.map((candidate) => [candidate.id, candidate.effort]),
        [
          ["light", "low"],
          ["deep", "high"],
        ],
        `${priority} on ${kind}`,
      );
      assert.ok((ranked[0]?.score ?? 0) > (ranked[1]?.score ?? 0));
    }
  }
});

test("a chosen effort is what candidates are scored at, clamped to each model's levels", () => {
  const efforts = Object.fromEntries(
    rankByEffort("fast", "xhigh").map((candidate) => [candidate.id, candidate.effort]),
  );
  assert.deepEqual(efforts, { light: "medium", deep: "xhigh" });
});

test("effort costs a model with no known price too, and never one on a free account", () => {
  const deep = makeBackend({ id: "deep", efforts: ["high"], speed: 0 });
  const light = makeBackend({ id: "light", efforts: ["low"], speed: 0 });
  const scores = (kind: Account["kind"]) =>
    rankCandidates(
      [deep, light].map((backend) => ({
        backend,
        account: makeAccount("main", { kind }),
        headroom: 1,
      })),
      "chat",
      "cheap",
      1,
      0.05,
    );
  const [first, second] = scores("subscription");
  assert.equal(first?.id, "light");
  assert.ok((first?.score ?? 0) > (second?.score ?? 0));
  const free = scores("free");
  assert.equal(free[0]?.score, free[1]?.score);
});

test("a model with no effort setting scores like one at the level the prompt calls for", () => {
  const account = makeAccount("main");
  const plain = makeBackend({ id: "plain" });
  const levels = makeBackend({ id: "levels", efforts: ["low", "medium", "high"] });
  for (const complexity of [1, 2, 3] as const) {
    const [a, b] = rankCandidates(
      [plain, levels].map((backend) => ({ backend, account, headroom: 1 })),
      "chat",
      "balanced",
      complexity,
      0.05,
    );
    assert.equal(a?.score, b?.score);
    assert.equal(a?.effort, null);
  }
});

test("both decision prompts show the effort each candidate would run at", () => {
  const account = makeAccount("main");
  const a = makeBackend({ id: "a", efforts: ["high"] });
  const b = makeBackend({ id: "b" });
  const ranked = rankCandidates(
    [a, b].map((backend) => ({ backend, account, headroom: 1 })),
    "chat",
    "balanced",
    1,
    0.05,
  );
  const backends = new Map([a, b].map((backend) => [backend.id, backend]));
  const prompt = buildDecisionPrompt({ request: "hi" }, ranked, backends, "balanced");
  assert.match(prompt, /\(id \|.*\| effort it would run at \|/);
  assert.match(prompt, /- a \|.*\| high effort \|/);
  assert.match(prompt, /- b \|.*\| no effort setting \|/);

  const guides = optionGuides(ranked, backends);
  assert.equal(guides.get("a")?.effort, "would run at high effort");
  assert.equal(guides.get("b")?.effort, undefined);
});

test("stopping short of the effort called for is a saving only under Fastest and Save quota", () => {
  const account = makeAccount("main");
  const capped = makeBackend({ id: "capped", efforts: ["low"] });
  const full = makeBackend({ id: "full", efforts: ["low", "medium", "high", "xhigh"] });
  const lead = (priority: Priority) => {
    const ranked = rankCandidates(
      [full, capped].map((backend) => ({ backend, account, headroom: 1 })),
      "chat",
      priority,
      3,
      0.05,
    );
    const score = (id: string) => ranked.find((candidate) => candidate.id === id)?.score ?? 0;
    return score("capped") - score("full");
  };
  assert.ok(lead("fast") > 0);
  assert.ok(lead("cheap") > 0);
  assert.equal(lead("balanced"), 0);
  assert.equal(lead("quality"), 0);
});
