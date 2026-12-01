import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { UsageLedger } from "model-backends";
import {
  Autopilot,
  LABELS,
  modelMaker,
  parseReview,
  prBody,
  slugify,
  testFileChanges,
} from "../src/autopilot.ts";
import type { AutopilotDeps, Build, Issue } from "../src/autopilot.ts";
import { ExecError } from "../src/commands.ts";
import type { CheckOutcome, Exec } from "../src/commands.ts";
import { Engine } from "../src/engine.ts";
import { SessionStore } from "../src/sessions.ts";
import { BackendError } from "../src/types.ts";
import type { AutopilotConfig, RoutedInput } from "../src/types.ts";
import { makeBackend, makeConfig, scriptedAdapters } from "./helpers.ts";
import type { Script } from "./helpers.ts";

const temp: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temp.push(dir);
  return dir;
}
const ledgers: UsageLedger[] = [];
after(() => {
  for (const ledger of ledgers) ledger.close();
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

const READY: string = LABELS.ready.name;

interface GitHubOptions {
  issues?: Issue[];
  /** Who added the ready label. */
  labeler?: string;
  /** Commits on the branch when the agent is done. */
  commits?: number;
  refs?: string[];
  diff?: string;
  nameStatus?: string;
  /** git status --porcelain output after the agent's run. */
  dirty?: string;
}

/** A pretend git and gh: records every call and keeps the issues' labels and comments. */
function fakeGitHub(options: GitHubOptions = {}) {
  const issues = options.issues ?? [
    { number: 12, title: "Add dark mode", body: "Add a dark theme.", url: "https://x/12" },
  ];
  const labels = new Map(issues.map((issue) => [issue.number, new Set<string>([READY])]));
  const calls: { file: string; args: string[]; cwd: string; input?: string }[] = [];
  const comments: { issue: number; body: string }[] = [];
  const prs: { args: string[]; body: string }[] = [];
  let dirty = options.dirty ?? "";
  const exec: Exec = async (file, args, { cwd, input }) => {
    calls.push({ file, args, cwd, input });
    const [first, second] = args;
    if (file === "gh") {
      if (first === "repo") {
        return JSON.stringify({ nameWithOwner: "me/app", defaultBranchRef: { name: "main" } });
      }
      if (first === "label" && second === "list") return "[]";
      if (first === "label") return "";
      if (first === "issue" && second === "list") {
        return JSON.stringify(issues.filter((issue) => labels.get(issue.number)?.has(READY)));
      }
      if (first === "api" && second === "user") return "me\n";
      if (first === "api") return `someone-earlier\n${options.labeler ?? "me"}\n`;
      if (first === "issue" && second === "edit") {
        const set = labels.get(Number(args[2])) ?? new Set<string>();
        for (let index = 3; index < args.length; index += 2) {
          if (args[index] === "--add-label") set.add(args[index + 1] as string);
          if (args[index] === "--remove-label") set.delete(args[index + 1] as string);
        }
        labels.set(Number(args[2]), set);
        return "";
      }
      if (first === "issue" && second === "comment") {
        comments.push({ issue: Number(args[2]), body: input ?? "" });
        return "";
      }
      if (first === "pr") {
        prs.push({ args, body: input ?? "" });
        return "https://github.com/me/app/pull/99\n";
      }
    }
    if (file === "git") {
      if (first === "worktree" && second === "add") mkdirSync(args[4] as string);
      if (first === "worktree" && second === "remove")
        rmSync(args[3] as string, { recursive: true });
      if (first === "show-ref") {
        if (options.refs?.includes(args[3] as string)) return "";
        throw new ExecError("git show-ref failed", "");
      }
      if (first === "status") {
        const out = dirty;
        dirty = "";
        return out;
      }
      if (first === "rev-list") return `${options.commits ?? 2}\n`;
      if (first === "diff" && second === "--name-status") return options.nameStatus ?? "";
      if (first === "diff") return options.diff ?? "diff --git a/x b/x\n+dark mode\n";
    }
    return "";
  };
  const ran = (pattern: RegExp) =>
    calls.filter((call) => pattern.test(`${call.file} ${call.args.join(" ")}`));
  return { exec, calls, labels, comments, prs, ran };
}

/** Replies in turn, then repeats the last one. */
function inTurn(texts: string[]): Script {
  let index = 0;
  return async function* () {
    const text = texts[Math.min(index, texts.length - 1)] as string;
    index += 1;
    yield { type: "text", text };
  };
}

interface Setup {
  github?: GitHubOptions;
  builder?: Script;
  reviews?: string[];
  /** Leave out the reviewer from another maker. */
  noOtherMaker?: boolean;
  checks?: CheckOutcome[];
  config?: Partial<AutopilotConfig>;
  file?: string | null;
}

function setup(options: Setup = {}) {
  const repo = tempDir("autopilot-repo-");
  const worktrees = path.join(tempDir("autopilot-data-"), "worktrees");
  const backends = [
    makeBackend({ id: "builder", adapter: "claude-cli", model: "claude-opus-5-5" }),
    // Ranks first for the review, but is by the same maker as the builder.
    makeBackend({ id: "same-maker", adapter: "anthropic", model: "claude-sonnet-5-5" }),
    ...(options.noOtherMaker
      ? []
      : [
          makeBackend({
            id: "other-maker",
            adapter: "openai",
            model: "gpt-6",
            skills: { code: 5, chat: 5 },
          }),
        ]),
  ];
  const reviews = inTurn(options.reviews ?? ["VERDICT: APPROVE\n- Does what the issue asks."]);
  const { adapters, calls } = scriptedAdapters({
    builder: options.builder ?? inTurn(["Closes #12\n\nAdds a dark theme."]),
    "same-maker": reviews,
    "other-maker": reviews,
  });
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig(backends),
    ledger,
    adapters,
    env: {},
    hasCommand: () => true,
  });
  const sessions = new SessionStore(engine, null);
  const github = fakeGitHub(options.github);
  const outcomes = [...(options.checks ?? [])];
  const checked: string[] = [];
  const config: AutopilotConfig = {
    enabled: true,
    repos: [{ folder: repo, checks: ["npm test"] }],
    pollMs: 60 * 60_000,
    maxRunning: 1,
    maxPerDay: 5,
    fixRounds: 2,
    labelers: [],
    ...options.config,
  };
  const deps: AutopilotDeps = {
    config,
    sessions,
    engine,
    exec: github.exec,
    runCheck: async (command) => {
      checked.push(command);
      return outcomes.shift() ?? { ok: true, code: 0, output: "all good" };
    },
    file: options.file ?? null,
    worktrees,
    env: {},
  };
  // The autopilot keeps this object, so a test can swap a runner in it.
  const autopilot = new Autopilot(deps);
  const agentCalls = () => calls.filter((call) => call.backend === "builder");
  const reviewCalls = () => calls.filter((call) => call.backend !== "builder");
  const run = async () => {
    await autopilot.poll();
    await autopilot.idle();
    return autopilot.view().builds[0] as Build;
  };
  return {
    autopilot,
    deps,
    sessions,
    github,
    repo,
    worktrees,
    agentCalls,
    reviewCalls,
    checked,
    run,
  };
}

const lastPrompt = (input: RoutedInput) => input.messages.at(-1)?.content ?? "";

test("a ready issue becomes a reviewed pull request, built in its own worktree", async () => {
  const { github, sessions, repo, worktrees, agentCalls, reviewCalls, checked, run } = setup();
  const build = await run();

  assert.equal(build.state, "pr-open");
  assert.equal(build.branch, "switchboard/12-add-dark-mode");
  assert.equal(build.prUrl, "https://github.com/me/app/pull/99");
  assert.deepEqual(build.models, ["builder"]);

  // The labels were created, and the issue moved from ready to building to pr-open.
  assert.equal(github.ran(/^gh label create/).length, Object.keys(LABELS).length);
  assert.deepEqual([...(github.labels.get(12) ?? [])], [LABELS.prOpen.name]);
  assert.deepEqual(github.comments, []);

  // The agent worked in a fresh worktree outside the repo, from the default branch.
  const [add] = github.ran(/^git worktree add/);
  assert.equal(add?.cwd, repo);
  assert.deepEqual(add?.args.slice(2), [
    "-b",
    "switchboard/12-add-dark-mode",
    path.join(worktrees, "me-app-12"),
    "origin/main",
  ]);
  assert.equal(agentCalls()[0]?.input.folder, path.join(worktrees, "me-app-12"));
  assert.match(
    lastPrompt(agentCalls()[0]!.input),
    /Issue #12: Add dark mode\n\nAdd a dark theme\./,
  );
  assert.match(lastPrompt(agentCalls()[0]!.input), /Don't push and don't open a pull request/);
  assert.deepEqual(checked, ["npm test"]);
  assert.equal(existsSync(path.join(worktrees, "me-app-12")), false, "the worktree is removed");
  // Nothing ran in the repo's own checkout but fetches, branch lookups and worktree bookkeeping.
  for (const call of github.calls.filter((entry) => entry.file === "git" && entry.cwd === repo)) {
    assert.ok(
      ["fetch", "worktree", "show-ref"].includes(call.args[0] as string),
      call.args.join(" "),
    );
  }

  // The review skipped the higher-ranked model by the builder's maker.
  assert.deepEqual(
    reviewCalls().map((call) => call.backend),
    ["other-maker"],
  );
  assert.match(lastPrompt(reviewCalls()[0]!.input), /```diff\ndiff --git a\/x b\/x/);

  // The dashboard pushed and opened a ready PR; the agent never did.
  assert.equal(github.ran(/^git push -u origin switchboard\/12-add-dark-mode$/).length, 1);
  const [pr] = github.prs;
  assert.ok(pr && !pr.args.includes("--draft"));
  assert.equal(pr.args[pr.args.indexOf("--title") + 1], "Add dark mode");
  assert.equal(pr.body.match(/Closes #12/g)?.length, 1);
  assert.match(pr.body, /\*\*Approved\*\* by other-maker\./);
  assert.match(pr.body, /- Passed: `npm test`/);
  assert.equal(github.ran(/^gh pr merge/).length, 0);

  // The build is an ordinary session, listed under its repo with the issue as its title.
  const [summary] = sessions.list();
  assert.equal(summary?.title, "#12 Add dark mode");
  assert.equal(summary?.group, repo);
  assert.equal(summary?.folder, path.join(worktrees, "me-app-12"));
});

test("an issue labelled ready by someone not allowed is skipped with a comment", async () => {
  const { github, sessions, run } = setup({ github: { labeler: "stranger" } });
  const build = await run();
  assert.equal(build.state, "skipped");
  assert.equal(sessions.list().length, 0);
  assert.equal(github.ran(/^git /).length, 0);
  assert.match(github.comments[0]?.body ?? "", /added by `stranger`, who isn't allowed/);
  assert.equal(github.labels.get(12)?.has(READY), false, "so it isn't turned down every poll");
});

test("the labellers in the config replace the gh account, ignoring case", async () => {
  const allowed = setup({ github: { labeler: "Friend" }, config: { labelers: ["friend"] } });
  assert.equal((await allowed.run()).state, "pr-open");
  const owner = setup({ github: { labeler: "me" }, config: { labelers: ["friend"] } });
  assert.equal((await owner.run()).state, "skipped");
});

test("a failed check goes back to the agent, and the fixed build opens a ready PR", async () => {
  const { github, agentCalls, checked, run } = setup({
    builder: inTurn(["First try.", "Closes #12\n\nFixed the failing test."]),
    checks: [{ ok: false, code: 1, output: "1 test failed: dark mode toggle" }],
  });
  const build = await run();
  assert.equal(build.state, "pr-open");
  assert.equal(build.round, 1);
  assert.deepEqual(checked, ["npm test", "npm test"]);
  const fix = lastPrompt(agentCalls()[1]!.input);
  assert.match(fix, /`npm test` failed with exit code 1/);
  assert.match(fix, /1 test failed: dark mode toggle/);
  assert.match(github.prs[0]?.body ?? "", /Fixed the failing test\.[\s\S]*using 1 of 2 fix rounds/);
});

test("checks that still fail after every fix round open a draft PR and hand the issue back", async () => {
  const failing = { ok: false, code: 2, output: "```\nError: broken\n```" };
  const { github, agentCalls, run } = setup({ checks: [failing, failing, failing] });
  const build = await run();
  assert.equal(build.state, "needs-you");
  assert.equal(agentCalls().length, 3);
  const [pr] = github.prs;
  assert.ok(pr?.args.includes("--draft"));
  assert.ok(pr);
  assert.match(pr.body, /\*\*Needs you:\*\* `npm test` still fails after 2 of 2 fix rounds/);
  assert.match(pr.body, /- Failed \(exit 2\): `npm test`/);
  // The output's own fence can't close the one around it.
  assert.match(pr.body, /````\n {2}```\n {2}Error: broken/);
  assert.match(pr.body, /Not reviewed\./);
  assert.deepEqual([...(github.labels.get(12) ?? [])], [LABELS.needsYou.name]);
  assert.match(
    github.comments[0]?.body ?? "",
    /draft pull request https:\/\/github\.com\/me\/app\/pull\/99/,
  );
});

test("a review asking for changes sends its findings back, then a new review approves", async () => {
  const { github, agentCalls, reviewCalls, run } = setup({
    reviews: ["**VERDICT: CHANGES**\n- The toggle isn't saved.", "VERDICT: APPROVE"],
  });
  const build = await run();
  assert.equal(build.state, "pr-open");
  assert.equal(reviewCalls().length, 2);
  assert.match(
    lastPrompt(agentCalls()[1]!.input),
    /other-maker reviewed the diff[\s\S]*The toggle isn't saved\./,
  );
  assert.match(github.prs[0]?.body ?? "", /\*\*Approved\*\* by other-maker/);
});

test("with no model from another maker, the PR opens as a draft that says it wasn't reviewed", async () => {
  const { github, reviewCalls, run } = setup({ noOtherMaker: true });
  const build = await run();
  assert.equal(build.state, "needs-you");
  assert.equal(reviewCalls().length, 0);
  const [pr] = github.prs;
  assert.ok(pr?.args.includes("--draft"));
  assert.ok(pr);
  assert.match(pr.body, /Not reviewed: no model from a maker other than Anthropic is available/);
});

test("a build with no commits opens no PR and says why on the issue", async () => {
  const { github, run } = setup({ github: { commits: 0 } });
  const build = await run();
  assert.equal(build.state, "needs-you");
  assert.equal(github.prs.length, 0);
  assert.equal(github.ran(/^git push/).length, 0);
  assert.match(
    github.comments[0]?.body ?? "",
    /agent made no commits, so there is no pull request/,
  );
  assert.match(github.comments[0]?.body ?? "", /Add the `autopilot: ready` label again/);
});

test("changes the agent left uncommitted are committed before the checks", async () => {
  const { github, run } = setup({ github: { dirty: " M src/theme.ts\n" } });
  await run();
  const commits = github.ran(/^git (add|commit)/).map((call) => call.args.join(" "));
  assert.deepEqual(commits, ["add --all", "commit -m Commit changes the agent left uncommitted"]);
});

test("the PR lists existing tests the build changed or deleted", async () => {
  const { github, run } = setup({
    github: { nameStatus: "M\ttest/theme.test.ts\nA\ttest/new.test.ts\nD\tsrc/old.ts\n" },
  });
  await run();
  assert.match(
    github.prs[0]?.body ?? "",
    /### Existing tests changed\n\n- `M test\/theme\.test\.ts`$/,
  );
  assert.doesNotMatch(github.prs[0]?.body ?? "", /new\.test\.ts/);
});

test("stopping the build's session hands the issue back and keeps the branch", async () => {
  const builder: Script = async function* (input) {
    yield { type: "text", text: "working" };
    await new Promise((resolve) => input.signal.addEventListener("abort", resolve));
    throw new BackendError("cancelled", "Request cancelled");
  };
  const { autopilot, sessions, github, worktrees } = setup({
    builder,
    github: { dirty: "?? half-done.ts\n" },
  });
  await autopilot.poll();
  let running;
  for (let tries = 0; tries < 200 && !running; tries += 1) {
    running = sessions.list().find((session) => session.status === "running");
    if (!running) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(running, "the build's session started");
  sessions.stop(running.id);
  await autopilot.idle();

  const build = autopilot.view().builds[0] as Build;
  assert.equal(build.state, "needs-you");
  assert.equal(github.prs.length, 0);
  assert.equal(github.ran(/^git push/).length, 0);
  assert.deepEqual(
    github.ran(/^git commit/).map((call) => call.args.at(-1)),
    ["Save the work in progress when the build stopped"],
  );
  assert.equal(github.ran(/^git branch -D/).length, 0);
  assert.match(
    github.comments[0]?.body ?? "",
    /stopped\. Its work so far is on the local branch `switchboard\/12-add-dark-mode`/,
  );
  assert.equal(existsSync(path.join(worktrees, "me-app-12")), false);
});

test("a failed agent run with no commits hands the issue back with the error", async () => {
  const { github, run } = setup({
    builder: async function* () {
      yield* [];
      throw new BackendError("bad_request", "The model refused");
    },
    github: { commits: 0 },
  });
  const build = await run();
  assert.equal(build.state, "needs-you");
  assert.match(build.note, /The agent's run failed: .*The model refused/);
  assert.equal(github.prs.length, 0);
});

test("a retry picks a branch name that doesn't overwrite the earlier attempt's", async () => {
  const { run } = setup({
    github: {
      refs: [
        "refs/heads/switchboard/12-add-dark-mode",
        "refs/remotes/origin/switchboard/12-add-dark-mode-2",
      ],
    },
  });
  assert.equal((await run()).branch, "switchboard/12-add-dark-mode-3");
});

test("builds start within your caps: one at a time, and so many a day", async () => {
  const issues = [13, 12].map((number) => ({
    number,
    title: `Issue ${number}`,
    body: "",
    url: `https://x/${number}`,
  }));
  const { autopilot, github } = setup({ github: { issues }, config: { maxPerDay: 1 } });
  await autopilot.poll();
  // The lowest number goes first, and only one runs at once.
  assert.equal(autopilot.view().running, 1);
  assert.equal(autopilot.view().builds[0]?.issue, 12);
  await autopilot.idle();
  await autopilot.poll();
  await autopilot.idle();
  const view = autopilot.view();
  assert.equal(view.startedToday, 1);
  assert.deepEqual(
    view.builds.map((build) => build.issue),
    [12],
  );
  assert.equal(github.labels.get(13)?.has(READY), true, "13 waits for the next day");
});

test("pausing stops new builds from starting", async () => {
  const { autopilot, github } = setup();
  assert.equal(autopilot.setPaused(true).paused, true);
  await autopilot.poll();
  assert.equal(github.calls.length, 0);
  assert.equal(autopilot.setPaused(false).paused, false);
  await autopilot.poll();
  await autopilot.idle();
  assert.equal(autopilot.view().builds[0]?.state, "pr-open");
});

test("a build the dashboard stopped in the middle of goes back to you after a restart", async () => {
  const file = path.join(tempDir("autopilot-state-"), "autopilot.json");
  const worktree = path.join(tempDir("autopilot-old-"), "me-app-7");
  mkdirSync(worktree);
  const interrupted: Partial<Build> = {
    id: "me/app#7",
    repo: "me/app",
    issue: 7,
    title: "Old work",
    url: "https://x/7",
    state: "checking",
    branch: "switchboard/7-old-work",
    worktree,
    sessionId: null,
    prUrl: null,
    note: "Running the checks",
    round: 0,
    models: [],
    startedAt: 1,
    updatedAt: 1,
  };
  const { deps, github, repo } = setup({ github: { issues: [] }, file });
  writeFileSync(
    file,
    JSON.stringify({ paused: false, started: [], builds: [{ ...interrupted, folder: repo }] }),
  );
  const restarted = new Autopilot({ ...deps, file });
  await restarted.start();
  restarted.stop();
  await restarted.idle();

  const [build] = restarted.view().builds;
  assert.equal(build?.state, "needs-you");
  assert.match(build?.note ?? "", /stopped while this build was running/);
  assert.equal(github.ran(/^git worktree remove/)[0]?.args.at(-1), worktree);
  assert.match(github.comments[0]?.body ?? "", /local branch `switchboard\/7-old-work`/);
  assert.deepEqual([...(github.labels.get(7) ?? [])], [LABELS.needsYou.name]);
  const saved = JSON.parse(readFileSync(file, "utf8")) as { builds: Build[] };
  assert.equal(saved.builds[0]?.state, "needs-you");
});

test("an error while setting up hands the issue back instead of leaving it building", async () => {
  const broken = setup();
  broken.deps.exec = async (file, args, options) => {
    if (file === "git" && args[0] === "fetch") throw new ExecError("git fetch failed: offline", "");
    return broken.github.exec(file, args, options);
  };
  const build = await broken.run();
  assert.equal(build.state, "needs-you");
  assert.match(build.note, /Autopilot hit an error: git fetch failed: offline/);
  assert.equal(broken.github.labels.get(12)?.has(LABELS.building.name), false);
  assert.equal(broken.github.labels.get(12)?.has(LABELS.needsYou.name), true);
});

test("the view says what autopilot is doing and against which caps", async () => {
  const { autopilot } = setup();
  const view = autopilot.view();
  assert.equal(view.enabled, true);
  assert.equal(view.lastPollAt, null);
  assert.deepEqual(
    [view.running, view.maxRunning, view.startedToday, view.maxPerDay],
    [0, 1, 0, 5],
  );
  await autopilot.poll();
  assert.notEqual(autopilot.view().lastPollAt, null);
  await autopilot.idle();
});

test("a poll that fails says why, per repo", async () => {
  const { autopilot, deps } = setup();
  deps.exec = async () => {
    throw new ExecError("gh repo failed: not signed in", "");
  };
  await autopilot.poll();
  assert.match(autopilot.view().error ?? "", /autopilot-repo-\w+: gh repo failed: not signed in/);
});

test("models are matched to their maker by id, so a review comes from elsewhere", () => {
  assert.equal(modelMaker("claude-opus-5-5"), "Anthropic");
  assert.equal(modelMaker("claude-sonnet-5.5"), "Anthropic");
  assert.equal(modelMaker("gpt-6.1-sol"), "OpenAI");
  assert.equal(modelMaker("gpt-5.3-codex"), "OpenAI");
  assert.equal(modelMaker("openai/gpt-oss-120b"), "OpenAI");
  assert.equal(modelMaker("gemini-3.8-flash-{effort}"), "Google");
  assert.equal(modelMaker("grok-4.7"), "xAI");
  assert.equal(modelMaker("meta-llama/llama-4-maverick"), "Meta");
  assert.equal(modelMaker("mai-code-1.1-flash"), "Microsoft");
  assert.equal(modelMaker("Mystery-1"), "mystery-1");
});

test("a branch slug keeps letters and numbers from the title", () => {
  assert.equal(slugify("Add dark mode (settings)!"), "add-dark-mode-settings");
  assert.equal(slugify("Ünïcödé façade"), "unicode-facade");
  assert.equal(slugify("???"), "issue");
  assert.equal(slugify("a".repeat(60)).length, 40);
});

test("a review's verdict is read from its first verdict line", () => {
  assert.deepEqual(parseReview("VERDICT: APPROVE"), { verdict: "approve", findings: "" });
  assert.deepEqual(parseReview("Looked closely.\n**Verdict: changes**\n- Bug in x\n- Bug in y"), {
    verdict: "changes",
    findings: "- Bug in x\n- Bug in y",
  });
  assert.equal(parseReview("Looks fine to me."), null);
});

test("only existing test files count as changed tests", () => {
  assert.deepEqual(
    testFileChanges(
      [
        "M\ttest/a.test.ts",
        "A\ttest/new.test.ts",
        "D\tsrc/__tests__/b.js",
        "R087\ttests/old_test.py\ttests/new_test.py",
        "M\tsrc/latest.ts",
      ].join("\n"),
    ),
    ["M test/a.test.ts", "D src/__tests__/b.js", "R tests/old_test.py → tests/new_test.py"],
  );
});

test("the PR body adds Closes only when the agent left it out", () => {
  const base = {
    issue: 5,
    checks: [],
    review: null,
    testChanges: [],
    models: ["Claude Code"],
    rounds: 0,
    fixRounds: 2,
    failure: null,
  };
  assert.match(prBody({ ...base, description: "Did it." }), /^Closes #5\n\nDid it\./);
  assert.match(
    prBody({ ...base, description: "Fixes #5 by doing it." }),
    /^Fixes #5 by doing it\./,
  );
  assert.match(prBody({ ...base, description: "Closes #50" }), /^Closes #5\n\nCloses #50/);
});

test("shutting down mid-build leaves the issue for the next start to hand back", async () => {
  const builder: Script = async function* (input) {
    yield { type: "text", text: "working" };
    await new Promise((resolve) => input.signal.addEventListener("abort", resolve));
    throw new BackendError("cancelled", "Request cancelled");
  };
  const { autopilot, sessions, github, worktrees } = setup({ builder });
  await autopilot.poll();
  let running;
  for (let tries = 0; tries < 200 && !running; tries += 1) {
    running = sessions.list().find((session) => session.status === "running");
    if (!running) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(running);
  const before = github.calls.length;
  // In the order the dashboard shuts down.
  autopilot.stop();
  sessions.stopAll();
  await autopilot.idle();
  assert.equal(autopilot.view().builds[0]?.state, "building");
  assert.deepEqual(
    github.calls.slice(before).map((call) => `${call.file} ${call.args[0]}`),
    [],
  );
  assert.equal(github.labels.get(12)?.has(LABELS.building.name), true);
  assert.equal(existsSync(path.join(worktrees, "me-app-12")), true);
});
