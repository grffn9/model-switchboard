import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildDecisionPrompt,
  canHandle,
  classify,
  DECISION_SHORTLIST,
  estimateComplexity,
  inputModes,
  parseVerdict,
  rankCandidates,
} from "../src/router.ts";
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
    "hi",
    ranked,
    new Map(backends.map((b) => [b.id, b])),
    "balanced",
  );
  const rows = prompt.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(rows.length, DECISION_SHORTLIST);
  assert.ok(rows[0]?.startsWith(`- ${ranked[0]?.id} |`));
});
