/**
 * The orchestrator and autopilot together against real git, with a local bare repo in place of
 * GitHub, for what a pretend git can't show: that goals built at the same time all reach the main
 * branch, each only once it has been checked together with what merged before it.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { UsageLedger } from "model-backends";
import { Autopilot } from "../src/autopilot.ts";
import { execText, gitInTurn } from "../src/commands.ts";
import type { Exec } from "../src/commands.ts";
import { Engine } from "../src/engine.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import type { App } from "../src/orchestrator.ts";
import { SessionStore } from "../src/sessions.ts";
import { makeBackend, makeConfig, scriptedAdapters } from "./helpers.ts";
import type { Script } from "./helpers.ts";

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "side-by-side-")));
const ledger = new UsageLedger(":memory:");
after(() => {
  ledger.close();
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// A git with no global or system config, so signing or hooks of yours don't get in the way.
const emptyConfig = path.join(base, "gitconfig");
writeFileSync(emptyConfig, "");
const env: Record<string, string | undefined> = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" });
}

const ACCEPTANCE = "node --test acceptance/";

test("three goals built at once all merge, the two that conflict included", async () => {
  const remote = path.join(base, "remote.git");
  mkdirSync(remote);
  git(remote, "init", "--quiet", "--bare", "-b", "main");
  const apps = path.join(base, "apps");
  mkdirSync(apps);

  // GitHub, played by the bare repo, with issues and pull requests kept in memory.
  const issues = new Map<number, { title: string; body: string; open: boolean }>();
  const prs: { branch: string; issue: number; merged: boolean }[] = [];
  const gh: Exec = async (_file, args, { cwd, input }) => {
    const [first, second, third] = args;
    const value = (name: string) => args[args.indexOf(name) + 1] ?? "";
    if (first === "repo" && second === "create") {
      git(cwd, "remote", "add", "origin", remote);
      git(cwd, "push", "--quiet", "-u", "origin", "HEAD");
      return "";
    }
    if (first === "repo") {
      return JSON.stringify({
        nameWithOwner: "me/trip-planner",
        url: "https://github.com/me/trip-planner",
        defaultBranchRef: { name: "main" },
      });
    }
    if (first === "label") return second === "list" ? "[]" : "";
    // No Copilot credits left, so goals merge without waiting for its review.
    if (first === "api" && second === "copilot_internal/user") {
      return JSON.stringify({
        quota_snapshots: { premium_interactions: { remaining: 0, overage_permitted: false } },
      });
    }
    if (first === "issue" && second === "create") {
      const number = issues.size + 1;
      issues.set(number, { title: value("--title"), body: input ?? "", open: true });
      return `https://github.com/me/trip-planner/issues/${number}\n`;
    }
    if (first === "issue" && second === "view") {
      const issue = issues.get(Number(third));
      const state = issue?.open ? "OPEN" : "CLOSED";
      return JSON.stringify({ ...issue, number: Number(third), labels: [], state });
    }
    if (first === "pr" && second === "create") {
      const branch = value("--head");
      prs.push({ branch, issue: Number(branch.match(/\/(\d+)-/)?.[1]), merged: false });
      return `https://github.com/me/trip-planner/pull/${prs.length}\n`;
    }
    if (first === "pr" && second === "list") {
      const open = prs.flatMap((pr, index) =>
        pr.branch === value("--head") && !pr.merged
          ? [
              {
                url: `https://github.com/me/trip-planner/pull/${index + 1}`,
                isCrossRepository: false,
              },
            ]
          : [],
      );
      return JSON.stringify(open);
    }
    const pr = prs[Number(third) - 1];
    if (first === "pr" && second === "view") {
      return JSON.stringify({ state: pr?.merged ? "MERGED" : "OPEN" });
    }
    if (first === "pr" && second === "merge" && pr) {
      const sha = value("--match-head-commit");
      assert.equal(git(remote, "rev-parse", pr.branch).trim(), sha);
      // Throws if main has anything this wasn't checked with.
      git(remote, "merge-base", "--is-ancestor", "main", sha);
      const squashed = git(
        remote,
        "commit-tree",
        `${sha}^{tree}`,
        "-p",
        "main",
        "-m",
        `${issues.get(pr.issue)?.title} (#${pr.issue})`,
      ).trim();
      git(remote, "update-ref", "refs/heads/main", squashed);
      pr.merged = true;
      (issues.get(pr.issue) as { open: boolean }).open = false;
    }
    return "";
  };
  const exec = gitInTurn((file, args, options) =>
    file === "git" ? execText(file, args, { ...options, env }) : gh(file, args, options),
  );

  // The goals, and the file each one's agent writes: the first two write the same one.
  const goals = [
    { title: "Add stops", file: "trip.txt", line: "stops" },
    { title: "Add costs", file: "trip.txt", line: "costs" },
    { title: "Add maps", file: "maps.txt", line: "maps" },
  ];
  let atWork = 0;
  let resolved = 0;
  let allStarted!: () => void;
  const together = new Promise<void>((resolve) => (allStarted = resolve));
  const agent: Script = async function* (input) {
    const text = input.messages.at(-1)?.content ?? "";
    const folder = input.folder ?? "";
    let reply = "";
    if (text.startsWith("Set up this repo")) {
      mkdirSync(path.join(folder, "acceptance"), { recursive: true });
      writeFileSync(path.join(folder, "acceptance", "trip.test.js"), "// a trip\n");
      mkdirSync(path.join(folder, ".switchboard"), { recursive: true });
      writeFileSync(
        path.join(folder, ".switchboard", "app.json"),
        JSON.stringify({ checks: ["check"], acceptance: ACCEPTANCE }),
      );
      reply = "Set up.";
    } else if (text.startsWith("You are planning")) {
      // All of them the first time; after that there's nothing more to start.
      const next = issues.size ? [] : goals;
      reply = JSON.stringify({
        goals: next.map(({ title }) => ({
          title,
          goal: `${title}.\n\nDone when:\n- It's there.`,
        })),
      });
    } else if (text.startsWith("Work on GitHub issue #")) {
      // None is done before all have started, so every one starts from the same main branch.
      atWork += 1;
      if (atWork === goals.length) allStarted();
      await together;
      const number = Number(/issue #(\d+)/.exec(text)?.[1]);
      const { file, line } = goals[number - 1] as (typeof goals)[number];
      writeFileSync(path.join(folder, file), `${line}\n`);
      reply = `Closes #${number}\n\nAdds ${line}.`;
    } else if (text.startsWith("Other work merged into main")) {
      resolved += 1;
      assert.throws(() => git(folder, "merge", "--no-edit", "origin/main"));
      writeFileSync(path.join(folder, "trip.txt"), "stops\ncosts\n");
      git(folder, "add", "trip.txt");
      git(folder, "commit", "--quiet", "--no-edit");
      reply = "Adds it beside the other.";
    } else if (text.startsWith("Check whether a pull request")) reply = "VERDICT: MET";
    else if (text.startsWith("Judge whether an app")) reply = "VERDICT: DONE";
    yield { type: "text", text: reply };
  };

  const { adapters } = scriptedAdapters({ builder: agent, judge: agent });
  const engine = new Engine({
    config: makeConfig([
      makeBackend({ id: "builder", adapter: "claude-cli", model: "claude-opus-5-5" }),
      makeBackend({ id: "judge", adapter: "openai", model: "gpt-6" }),
    ]),
    ledger,
    adapters,
    env: {},
    hasCommand: () => true,
  });
  const sessions = new SessionStore(engine, null);
  const worktrees = path.join(base, "worktrees");
  // What each check of a goal found in its worktree.
  const seen: string[] = [];
  const runCheck = async (command: string, cwd: string) => {
    if (command !== ACCEPTANCE) {
      const there = ["trip.txt", "maps.txt"].filter((file) => existsSync(path.join(cwd, file)));
      seen.push(there.join("+"));
      return { ok: true, code: 0, output: "" };
    }
    const ok = existsSync(path.join(cwd, "maps.txt")) && existsSync(path.join(cwd, "trip.txt"));
    return { ok, code: ok ? 0 : 1, output: ok ? "passing" : "failing" };
  };
  const autopilot = new Autopilot({
    config: {
      enabled: false,
      repos: [],
      pollMs: 60 * 60_000,
      maxRunning: 3,
      maxPerDay: 20,
      fixRounds: 2,
      labelers: [],
      askMinutes: 3,
    },
    sessions,
    engine,
    exec,
    runCheck,
    file: null,
    worktrees,
    env,
  });
  const orchestrator = new Orchestrator({
    config: { folder: apps, private: true, maxGoals: 40, goalTries: 3, planAhead: 0 },
    engine,
    sessions,
    autopilot,
    exec,
    runCheck,
    file: null,
    worktrees,
    env,
    atOnce: 3,
  });
  await orchestrator.create({
    name: "Trip planner",
    charter: "A trip.\n\n## Done when\n- It's planned.",
  });
  await orchestrator.idle();

  const app = orchestrator.view().apps[0] as App;
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(
    app.goals.map((goal) => [goal.issue, goal.state, goal.tries]),
    [
      [1, "merged", 0],
      [2, "merged", 0],
      [3, "merged", 0],
    ],
    "each in one try, with no rebuild",
  );
  assert.equal(prs.length, 3, "one pull request each");
  assert.equal(resolved, 1, "only the pair that clashed needed an agent to sort it out");
  // All of the work is on the main branch, none of it lost to another's.
  assert.equal(git(remote, "show", "main:trip.txt"), "stops\ncosts\n");
  assert.equal(git(remote, "show", "main:maps.txt"), "maps\n");
  assert.ok(seen.includes("trip.txt+maps.txt"), "a goal was checked with another's work in it");
  const log = git(remote, "log", "--format=%s", "main").trim().split("\n");
  assert.deepEqual(log.slice(0, 3).sort(), ["Add costs (#2)", "Add maps (#3)", "Add stops (#1)"]);
  assert.deepEqual(readdirSync(worktrees), [], "no worktree is left");
});
