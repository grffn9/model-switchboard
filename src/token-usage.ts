/**
 * The tokens builds and apps used, from what the ledger has for their jobs: only numbers the
 * providers reported, with a count of the calls that reported none.
 */
import type { JobUsage } from "model-backends";

/**
 * The ledger's job for one autopilot build: its issue, as `owner/name#number`, and when it started,
 * since an issue may be built more than once.
 */
export function buildJob(build: { id: string; startedAt: number }): string {
  return `${buildPrefix(build.id)}${build.startedAt}`;
}

/** What every build of one issue's jobs start with. */
function buildPrefix(issue: string): string {
  return `build:${issue}:`;
}

/**
 * The ledger's job for an app's own calls: its charter, setup, plans, checks, rewrites and options.
 * Its goals' builds are autopilot's, under their own jobs.
 */
export function appJob(app: { id: string }): string {
  return `app:${app.id}`;
}

/** What a set of calls reported, summed. */
export interface TokenCounts {
  /** Calls that reported their usage, which the sums cover. */
  calls: number;
  /** Calls that used quota, or may have, and reported nothing, so they aren't in the sums. */
  unreported: number;
  /** Every input token, the cache included. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  /** Every output token, reasoning included. */
  outputTokens: number;
  reasoningTokens: number;
  /** The cost the CLIs put on the calls, such as Claude Code's at list price; null if none did. */
  costUsd: number | null;
  /** Copilot AI credits; null when no call reported any. */
  credits: number | null;
}

export interface StageTokens extends TokenCounts {
  stage: string;
}

/** A job's or an app's tokens in all, and by stage. */
export interface TokenSummary extends TokenCounts {
  stages: StageTokens[];
}

/** Stages in the order a build or an app goes through them. Fix rounds sort by number. */
const ORDER = [
  "charter",
  "setup",
  "plan",
  "goal draft",
  "build",
  "fix round",
  "Copilot fix",
  "catch-up",
  "goal check",
  "app check",
  "rewrite",
  "advice",
];

const FIX_ROUND = /^fix round (\d+)$/;

function rank(stage: string): [number, number] {
  const round = FIX_ROUND.exec(stage);
  if (round) return [ORDER.indexOf("fix round"), Number(round[1])];
  const at = ORDER.indexOf(stage);
  return [at === -1 ? ORDER.length : at, 0];
}

const sumOrNull = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : a + b);

function add<T extends TokenCounts>(total: T, counts: TokenCounts): T {
  return {
    ...total,
    calls: total.calls + counts.calls,
    unreported: total.unreported + counts.unreported,
    inputTokens: total.inputTokens + counts.inputTokens,
    cachedInputTokens: total.cachedInputTokens + counts.cachedInputTokens,
    cacheWriteTokens: total.cacheWriteTokens + counts.cacheWriteTokens,
    outputTokens: total.outputTokens + counts.outputTokens,
    reasoningTokens: total.reasoningTokens + counts.reasoningTokens,
    costUsd: sumOrNull(total.costUsd, counts.costUsd),
    credits: sumOrNull(total.credits, counts.credits),
  };
}

const NONE: TokenCounts = {
  calls: 0,
  unreported: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costUsd: null,
  credits: null,
};

/** Ledger rows summed by stage, across their jobs, or null when there are none. */
export function summarize(rows: JobUsage[]): TokenSummary | null {
  if (!rows.length) return null;
  const byStage = new Map<string, StageTokens>();
  for (const row of rows) {
    byStage.set(row.stage, add(byStage.get(row.stage) ?? { ...NONE, stage: row.stage }, row));
  }
  const stages = [...byStage.values()].sort((a, b) => {
    const [x, y] = [rank(a.stage), rank(b.stage)];
    return x[0] - y[0] || x[1] - y[1] || a.stage.localeCompare(b.stage);
  });
  const total = stages.reduce<TokenCounts>((sum, stage) => add(sum, stage), NONE);
  return { ...total, stages };
}

/**
 * An app's tokens: its own calls, under its app job, and its goals' builds, whose jobs start with
 * the app's repo and the goal's issue. A build of another issue in the same repo isn't the app's.
 */
export function appTokens(
  rows: JobUsage[],
  app: { id: string; repo: string | null; goals: { issue: number }[] },
): TokenSummary | null {
  const own = appJob(app);
  const repo = app.repo?.toLowerCase();
  const builds = repo ? app.goals.map((goal) => buildPrefix(`${repo}#${goal.issue}`)) : [];
  return summarize(
    rows.filter((row) => {
      if (row.job === own) return true;
      const job = row.job.toLowerCase();
      return builds.some((prefix) => job.startsWith(prefix));
    }),
  );
}
