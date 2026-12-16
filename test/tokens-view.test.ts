import assert from "node:assert/strict";
import { test } from "node:test";
import { stageLines, tokensNote, tokensText } from "../public/tokens.js";

const counts = {
  calls: 3,
  unreported: 0,
  inputTokens: 1_234_567,
  cachedInputTokens: 800_000,
  cacheWriteTokens: 0,
  outputTokens: 45_600,
  reasoningTokens: 1_200,
  costUsd: null as number | null,
  credits: null as number | null,
};

test("tokens show what was reported: input with its cache, output with its reasoning", () => {
  assert.equal(
    tokensText({ ...counts, stages: [] }),
    "1.2M in · 800K cached · 45.6K out · 1.2K reasoning",
  );
  assert.equal(
    tokensText({
      ...counts,
      cacheWriteTokens: 30_000,
      credits: 3.0708,
      costUsd: 0.4211,
      stages: [],
    }),
    "1.2M in · 800K cached · 30K written to cache · 45.6K out · 1.2K reasoning · 3.07 AI credits · $0.42 reported cost",
  );
  assert.equal(tokensText(null), null, "nothing recorded yet, nothing shown");
});

test("calls that reported nothing are counted, not guessed at", () => {
  assert.equal(tokensNote({ ...counts, stages: [] }), null);
  assert.equal(
    tokensNote({ ...counts, unreported: 1, stages: [] }),
    "1 call reported no usage, so it isn't counted.",
  );
  assert.equal(
    tokensNote({ ...counts, unreported: 2, stages: [] }),
    "2 calls reported no usage, so they aren't counted.",
  );
  const none = { ...counts, calls: 0, unreported: 4, inputTokens: 0, outputTokens: 0 };
  assert.equal(tokensText({ ...none, stages: [] }), null, "no numbers to show");
  assert.equal(
    tokensNote({ ...none, stages: [] }),
    "No call reported its usage, so there are no numbers.",
  );
});

test("each stage gets a line, saying when its calls reported nothing", () => {
  const plain = { cachedInputTokens: 0, reasoningTokens: 0 };
  const stages = [
    { ...counts, ...plain, stage: "build", calls: 1, inputTokens: 1000, outputTokens: 50 },
    { ...counts, stage: "goal check", calls: 0, unreported: 1, inputTokens: 0, outputTokens: 0 },
    {
      ...counts,
      ...plain,
      stage: "fix round 1",
      calls: 1,
      unreported: 2,
      inputTokens: 10,
      outputTokens: 5,
    },
  ];
  assert.deepEqual(stageLines({ ...counts, stages }), [
    { stage: "build", text: "1K in · 50 out" },
    { stage: "goal check", text: "no usage reported" },
    { stage: "fix round 1", text: "10 in · 5 out (2 calls reported none)" },
  ]);
});
