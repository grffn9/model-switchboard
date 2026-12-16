import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobUsage } from "model-backends";
import { appTokens, summarize } from "../src/token-usage.ts";

function row(job: string, stage: string, fields: Partial<JobUsage> = {}): JobUsage {
  return {
    job,
    stage,
    calls: 1,
    unreported: 0,
    inputTokens: 100,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 10,
    reasoningTokens: 0,
    costUsd: null,
    credits: null,
    ...fields,
  };
}

test("a job's stages are summed in the order a build goes through them, with a total", () => {
  const job = "build:me/app#1:5";
  const summary = summarize([
    row(job, "goal check", { costUsd: 0.5 }),
    row(job, "fix round 10"),
    row(job, "fix round 2", { credits: 1.25 }),
    row(job, "build", { cachedInputTokens: 60, reasoningTokens: 4 }),
    row(job, "advice", { calls: 0, unreported: 2, inputTokens: 0, outputTokens: 0 }),
  ]);
  assert.deepEqual(
    summary?.stages.map((stage) => stage.stage),
    ["build", "fix round 2", "fix round 10", "goal check", "advice"],
  );
  assert.deepEqual(
    { ...summary, stages: undefined },
    {
      stages: undefined,
      calls: 4,
      unreported: 2,
      inputTokens: 400,
      cachedInputTokens: 60,
      cacheWriteTokens: 0,
      outputTokens: 40,
      reasoningTokens: 4,
      costUsd: 0.5,
      credits: 1.25,
    },
  );
  assert.equal(summarize([]), null, "no calls, no numbers");
});

test("an app's total is its own calls and its goals' builds, not other builds in its repo", () => {
  const rows = [
    row("app:trips", "plan"),
    row("app:trips", "setup"),
    row("build:me/trips#1:5", "build"),
    row("build:me/trips#1:9", "build", { inputTokens: 1 }),
    row("build:me/trips#2:7", "goal check"),
    row("build:me/trips#3:7", "build", { inputTokens: 5000 }),
    row("build:me/trips#11:7", "build", { inputTokens: 7000 }),
    row("app:other", "plan", { inputTokens: 9000 }),
  ];
  const app = { id: "trips", repo: "Me/Trips", goals: [{ issue: 1 }, { issue: 2 }] };
  const total = appTokens(rows, app);
  assert.equal(total?.inputTokens, 100 + 100 + 100 + 1 + 100);
  assert.equal(total?.calls, 5);
  assert.equal(appTokens(rows, { ...app, repo: null })?.inputTokens, 200, "no repo, no builds");
  assert.equal(appTokens([], app), null);
});
