import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
  claudeReader,
  copilotReader,
  LiveUsage,
  LiveUsageError,
  parseClaudeUsage,
  parseCopilotQuota,
} from "../src/live-usage.ts";
import type { LiveReader } from "../src/live-usage.ts";
import type { LimitUsage } from "../src/types.ts";
import { makeAccount } from "./helpers.ts";

/** The shape GitHub returns for an enterprise seat whose monthly credits are used up. */
const copilotExhausted = {
  copilot_plan: "enterprise",
  quota_reset_date: "2026-12-01",
  quota_reset_date_utc: "2026-12-01T00:00:00.000Z",
  quota_snapshots: {
    chat: { quota_id: "chat", unlimited: true, entitlement: 0, remaining: 0 },
    premium_interactions: {
      quota_id: "premium_interactions",
      unlimited: false,
      has_quota: false,
      overage_permitted: false,
      entitlement: 5000,
      remaining: 0,
      credits_used: 5000,
      percent_remaining: 0,
    },
  },
};

/** The shape Claude returns behind /usage in Claude Code. */
const claudeUsage = {
  five_hour: { utilization: 6.0, resets_at: "2026-11-23T23:10:00.153887+00:00" },
  seven_day: { utilization: 19.0, resets_at: "2026-11-28T02:00:00.153912+00:00" },
  seven_day_opus: null,
  extra_usage: { is_enabled: false },
};

test("Copilot credits map to a monthly limit with GitHub's reset date", () => {
  assert.deepEqual(parseCopilotQuota(copilotExhausted), [
    {
      window: "month",
      metric: "credits",
      used: 5000,
      limit: 5000,
      remaining: 0,
      resetsAt: Date.UTC(2026, 11, 1),
    },
  ]);
});

test("Copilot credits left are a share of the allowance", () => {
  const body = structuredClone(copilotExhausted);
  Object.assign(body.quota_snapshots.premium_interactions, { remaining: 1250, credits_used: 3750 });
  const [limit] = parseCopilotQuota(body);
  assert.equal(limit?.used, 3750);
  assert.equal(limit?.remaining, 0.25);
});

test("an unlimited Copilot plan has no limit", () => {
  const body = structuredClone(copilotExhausted);
  body.quota_snapshots.premium_interactions.unlimited = true;
  assert.deepEqual(parseCopilotQuota(body), []);
});

test("a Copilot reply without a credit quota is rejected", () => {
  assert.throws(() => parseCopilotQuota({ login: "someone" }), LiveUsageError);
});

test("Claude usage maps to percent of the 5-hour and weekly windows", () => {
  assert.deepEqual(parseClaudeUsage(claudeUsage), [
    {
      window: "5h",
      metric: "percent",
      used: 6,
      limit: 100,
      remaining: 0.94,
      resetsAt: Date.parse("2026-11-23T23:10:00.153Z"),
    },
    {
      window: "week",
      metric: "percent",
      used: 19,
      limit: 100,
      remaining: 0.81,
      resetsAt: Date.parse("2026-11-28T02:00:00.153Z"),
    },
  ]);
});

test("Claude usage over 100% leaves no headroom", () => {
  const [limit] = parseClaudeUsage({ five_hour: { utilization: 104, resets_at: null } });
  assert.equal(limit?.remaining, 0);
  assert.equal(limit?.resetsAt, null);
});

test("a Claude reply without usage windows is rejected", () => {
  assert.throws(() => parseClaudeUsage({ error: "nope" }), LiveUsageError);
});

const NOW = Date.UTC(2026, 10, 23, 12);
const signal = new AbortController().signal;

/** A fetch that records each request and answers with the given status and JSON body. */
function fakeFetch(status: number, body: unknown) {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    requests.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
    return new Response(JSON.stringify(body), { status });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

const offline = (async () => {
  throw new TypeError("fetch failed");
}) as typeof globalThis.fetch;

/** Answers commands from a table, so no real CLI or keychain is touched. */
function fakeRun(outputs: Record<string, string | null> = {}) {
  const runs: string[] = [];
  const run = async (command: string, args: string[]) => {
    const line = [command, ...args].join(" ");
    runs.push(line);
    return outputs[line] ?? null;
  };
  return { run, runs };
}

const copilotAccount = makeAccount("ghcp", { liveUsage: { source: "copilot" } });

test("Copilot usage is read with a GitHub token from the environment", async () => {
  const { fetch, requests } = fakeFetch(200, copilotExhausted);
  const { run, runs } = fakeRun();
  const read = copilotReader({ fetch, run, env: { GH_TOKEN: "env-token" } });
  const [limit] = await read(copilotAccount, signal);
  assert.equal(limit?.metric, "credits");
  assert.equal(requests[0]?.url, "https://api.github.com/copilot_internal/user");
  assert.equal(requests[0]?.headers.authorization, "token env-token");
  assert.deepEqual(runs, []);
});

test("COPILOT_GITHUB_TOKEN wins over the other GitHub tokens, as in the Copilot CLI", async () => {
  const { fetch, requests } = fakeFetch(200, copilotExhausted);
  const env = { GITHUB_TOKEN: "c", GH_TOKEN: "b", COPILOT_GITHUB_TOKEN: "a" };
  await copilotReader({ fetch, run: fakeRun().run, env })(copilotAccount, signal);
  assert.equal(requests[0]?.headers.authorization, "token a");
});

test("Copilot usage falls back to the gh sign-in", async () => {
  const { fetch, requests } = fakeFetch(200, copilotExhausted);
  const { run } = fakeRun({ "gh auth token": "gh-token" });
  await copilotReader({ fetch, run, env: {} })(copilotAccount, signal);
  assert.equal(requests[0]?.headers.authorization, "token gh-token");
});

test("Copilot usage without any GitHub sign-in says how to add one", async () => {
  const { fetch } = fakeFetch(200, copilotExhausted);
  await assert.rejects(
    copilotReader({ fetch, run: fakeRun().run, env: {} })(copilotAccount, signal),
    { name: "LiveUsageError", message: /gh auth login/ },
  );
});

test("a rejected GitHub token and an outage are reported plainly", async () => {
  const env = { GH_TOKEN: "t" };
  const { run } = fakeRun();
  await assert.rejects(
    copilotReader({ fetch: fakeFetch(401, {}).fetch, run, env })(copilotAccount, signal),
    { name: "LiveUsageError", message: "GitHub rejected the token in GH_TOKEN" },
  );
  await assert.rejects(copilotReader({ fetch: offline, run, env })(copilotAccount, signal), {
    name: "LiveUsageError",
    message: /Could not reach GitHub/,
  });
});

const claudeAccount = (configDir?: string) =>
  makeAccount("max", { liveUsage: { source: "claude", configDir } });

function claudeFiles(files: Record<string, unknown>) {
  const reads: string[] = [];
  const readText = async (file: string) => {
    reads.push(file);
    return file in files ? JSON.stringify(files[file]) : null;
  };
  return { readText, reads };
}

const signIn = (accessToken: string, expiresAt = NOW + 3_600_000) => ({
  claudeAiOauth: { accessToken, refreshToken: "never-sent", expiresAt },
});

test("Claude usage is read with the Claude Code sign-in in the account's folder", async () => {
  const folder = path.join("profiles", "max");
  const { readText } = claudeFiles({ [path.join(folder, ".credentials.json")]: signIn("abc") });
  const { fetch, requests } = fakeFetch(200, claudeUsage);
  const read = claudeReader({ fetch, readText, run: fakeRun().run, now: () => NOW });
  const limits = await read(claudeAccount(folder), signal);
  assert.deepEqual(
    limits.map((limit) => [limit.window, limit.used]),
    [
      ["5h", 6],
      ["week", 19],
    ],
  );
  assert.equal(requests[0]?.url, "https://api.anthropic.com/api/oauth/usage");
  assert.equal(requests[0]?.headers.authorization, "Bearer abc");
  assert.equal(requests[0]?.headers["anthropic-beta"], "oauth-2025-04-20");
});

test("Claude usage without a folder reads the default ~/.claude sign-in", async () => {
  const home = path.join("home", "me");
  const { readText, reads } = claudeFiles({
    [path.join(home, ".claude", ".credentials.json")]: signIn("abc"),
  });
  const { fetch } = fakeFetch(200, claudeUsage);
  const read = claudeReader({ fetch, readText, homedir: () => home, now: () => NOW });
  await read(claudeAccount(), signal);
  assert.deepEqual(reads, [path.join(home, ".claude", ".credentials.json")]);
});

test("on macOS the default Claude sign-in comes from the keychain", async () => {
  const { readText } = claudeFiles({});
  const { run, runs } = fakeRun({
    "security find-generic-password -s Claude Code-credentials -w": JSON.stringify(signIn("kc")),
  });
  const { fetch, requests } = fakeFetch(200, claudeUsage);
  const read = claudeReader({ fetch, readText, run, platform: "darwin", now: () => NOW });
  await read(claudeAccount(), signal);
  assert.equal(runs.length, 1);
  assert.equal(requests[0]?.headers.authorization, "Bearer kc");
});

test("an expired Claude sign-in is not sent and says how to refresh it", async () => {
  const { readText } = claudeFiles({
    [path.join("p", ".credentials.json")]: signIn("old", NOW - 1),
  });
  const { fetch, requests } = fakeFetch(200, claudeUsage);
  const read = claudeReader({ fetch, readText, run: fakeRun().run, now: () => NOW });
  await assert.rejects(read(claudeAccount("p"), signal), {
    name: "LiveUsageError",
    message: /expired.*claude/i,
  });
  assert.equal(requests.length, 0);
});

test("a missing or rejected Claude sign-in is reported plainly", async () => {
  const run = fakeRun().run;
  const missing = claudeReader({
    fetch: fakeFetch(200, claudeUsage).fetch,
    readText: claudeFiles({}).readText,
    run,
    platform: "win32",
    now: () => NOW,
  });
  await assert.rejects(missing(claudeAccount("p"), signal), {
    name: "LiveUsageError",
    message: /No Claude Code sign-in/,
  });

  const rejected = claudeReader({
    fetch: fakeFetch(401, {}).fetch,
    readText: claudeFiles({ [path.join("p", ".credentials.json")]: signIn("abc") }).readText,
    run,
    now: () => NOW,
  });
  await assert.rejects(rejected(claudeAccount("p"), signal), {
    name: "LiveUsageError",
    message: /expired.*claude/i,
  });
});

/** A reader that answers from a queue, recording each call. */
function scriptedReader(answers: (LimitUsage[] | Error)[]) {
  let calls = 0;
  const reader: LiveReader = async () => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    if (answer instanceof Error) throw answer;
    return answer as LimitUsage[];
  };
  return { reader, calls: () => calls };
}

const credits = (used: number): LimitUsage[] => [
  {
    window: "month",
    metric: "credits",
    used,
    limit: 100,
    remaining: 1 - used / 100,
    resetsAt: null,
  },
];

function clock(start = NOW) {
  let time = start;
  return { now: () => time, advance: (ms: number) => (time += ms) };
}

test("live usage is read at most once per refresh interval", async () => {
  const time = clock();
  const { reader, calls } = scriptedReader([credits(10), credits(20)]);
  const live = new LiveUsage({ copilot: reader }, { ttlMs: 60_000, now: time.now });
  await Promise.all([live.refresh([copilotAccount]), live.refresh([copilotAccount])]);
  assert.equal(calls(), 1);
  assert.deepEqual(live.get("ghcp"), { limits: credits(10), checkedAt: NOW, error: null });

  time.advance(30_000);
  await live.refresh([copilotAccount]);
  assert.equal(calls(), 1);
  time.advance(30_000);
  await live.refresh([copilotAccount]);
  assert.equal(live.get("ghcp").limits?.[0]?.used, 20);
});

test("a forced read skips the interval, as after switching billing source", async () => {
  const time = clock();
  const { reader, calls } = scriptedReader([credits(5000), credits(0)]);
  const live = new LiveUsage({ copilot: reader }, { ttlMs: 60_000, now: time.now });
  await live.refresh([copilotAccount]);
  time.advance(5_000);
  await live.refresh([copilotAccount], true);
  assert.equal(calls(), 2);
  assert.equal(live.get("ghcp").limits?.[0]?.used, 0);
});

test("a failed read keeps the last good numbers for a while and says why", async () => {
  const time = clock();
  const { reader } = scriptedReader([credits(10), new LiveUsageError("GitHub returned HTTP 502")]);
  const live = new LiveUsage({ copilot: reader }, { ttlMs: 0, maxAgeMs: 600_000, now: time.now });
  await live.refresh([copilotAccount]);
  time.advance(60_000);
  await live.refresh([copilotAccount]);
  assert.deepEqual(live.get("ghcp"), {
    limits: credits(10),
    checkedAt: NOW,
    error: "GitHub returned HTTP 502",
  });

  time.advance(600_000);
  assert.equal(live.get("ghcp").limits, null);
});

test("a read that never answers times out instead of holding up the dashboard", async () => {
  const hang: LiveReader = () => new Promise(() => {});
  const live = new LiveUsage({ copilot: hang }, { timeoutMs: 5 });
  await live.refresh([copilotAccount]);
  assert.match(live.get("ghcp").error ?? "", /did not answer/);
});

test("accounts without live usage, or with no reader for it, are never read", async () => {
  const { reader, calls } = scriptedReader([credits(1)]);
  const live = new LiveUsage({ copilot: reader });
  await live.refresh([makeAccount("plain"), claudeAccount("p")]);
  assert.equal(calls(), 0);
  assert.deepEqual(live.get("plain"), { limits: null, checkedAt: null, error: null });
});
