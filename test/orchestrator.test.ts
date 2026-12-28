import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { UsageLedger } from "model-backends";
import {
  advicePrompt,
  CHARTER_ADVICE_SCHEMA,
  HANDBACK_ADVICE_SCHEMA,
  parseAdvice,
} from "../src/advice.ts";
import { jsonIn } from "../src/agents.ts";
import type { Schema } from "../src/agents.ts";
import type { Alert } from "../src/alerts.ts";
import type { Build, CopilotComment } from "../src/autopilot.ts";
import { ExecError } from "../src/commands.ts";
import type { CheckOutcome, Exec } from "../src/commands.ts";
import { Engine } from "../src/engine.ts";
import {
  appCheckPrompt,
  AppError,
  appJob,
  charterQuestion,
  LOCKED,
  Orchestrator,
  parseAppVerdict,
  parseCharter,
  parsePlan,
  parseRewrite,
  planPrompt,
  planSchema,
  readAppFile,
  REWRITE_SCHEMA,
  rewritePrompt,
  startFiles,
  withDecisions,
} from "../src/orchestrator.ts";
import type { App, OrchestratorDeps, PlanGoal } from "../src/orchestrator.ts";
import { SessionStore } from "../src/sessions.ts";
import type { AppsConfig, AutopilotRepo, Effort, GoalSize, RoutedInput } from "../src/types.ts";
import { unattendedSettings } from "../src/trim-checks.ts";
import { damagedState, makeBackend, makeConfig, scriptedAdapters } from "./helpers.ts";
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

const CHARTER = "A trip planner for two.\n\n## Done when\n- You can add a stop.";
const APP_FILE = { checks: ["npm ci", "npm test"], acceptance: "node --test acceptance/" };
const ACCEPTANCE = APP_FILE.acceptance;

const prompt = (input: RoutedInput) => input.messages.at(-1)?.content ?? "";

interface Models {
  /** What the setup agent replies, in turn; it writes the app file unless told not to. */
  setup?: { reply: string; writeAppFile?: boolean }[];
  plans?: string[];
  rewrites?: string[];
  verdicts?: string[];
  /** The charters models write for a draft, in turn. */
  charters?: string[];
  /** What the agent that checks locked tests replies, in turn. */
  repairs?: string[];
  /** What a model replies when asked to lay out a question for you as options, in turn. */
  advice?: string[];
  /** What the setup agent replies to Copilot's comments, in turn. */
  copilotFixes?: { reply: string; writeAppFile?: boolean }[];
}

/** One script for every backend, answering by what it is asked. */
function models(options: Models) {
  const setup = [...(options.setup ?? [{ reply: "Set up a Node app." }])];
  const plans = [...(options.plans ?? [])];
  const rewrites = [...(options.rewrites ?? [])];
  const verdicts = [...(options.verdicts ?? ["VERDICT: DONE"])];
  const charters = [...(options.charters ?? [])];
  const repairs = [...(options.repairs ?? [])];
  const advice = [...(options.advice ?? [])];
  const copilotFixes = [...(options.copilotFixes ?? [])];
  const asked: { kind: string; text: string; settings?: RoutedInput["cliSettings"] }[] = [];
  /** The prompts that asked for options, kept apart so the steps' own order reads as before. */
  const advised: string[] = [];
  /** What each call was tagged with, by the first words of its prompt. */
  const tags: { start: string; job?: string; stage?: string }[] = [];
  /** The effort and the reply's schema each call was asked with, by its stage. */
  const askedWith = new Map<string | undefined, { effort?: Effort; replySchema?: Schema }>();
  const script: Script = async function* (input) {
    const text = prompt(input);
    tags.push({ start: text.split(/\s+/).slice(0, 3).join(" "), ...input.tag });
    askedWith.set(input.tag?.stage, { effort: input.effort, replySchema: input.replySchema });
    let reply = "";
    if (text.startsWith("Help the author of")) {
      advised.push(text);
      reply = advice.shift() ?? "";
    } else if (text.startsWith("Set up this repo")) {
      asked.push({ kind: "setup", text, settings: input.cliSettings });
      const turn = setup.shift() ?? { reply: "Done." };
      if (turn.writeAppFile !== false && input.folder) {
        mkdirSync(path.join(input.folder, ".switchboard"), { recursive: true });
        writeFileSync(
          path.join(input.folder, ".switchboard", "app.json"),
          JSON.stringify(APP_FILE),
        );
      }
      reply = turn.reply;
    } else if (text.startsWith("GitHub Copilot reviewed")) {
      asked.push({ kind: "copilot-fix", text });
      const turn = copilotFixes.shift() ?? { reply: "Fixed what Copilot found." };
      if (turn.writeAppFile === false && input.folder) {
        rmSync(path.join(input.folder, ".switchboard", "app.json"), { force: true });
      }
      reply = turn.reply;
    } else if (text.startsWith("Builds of")) {
      asked.push({ kind: "repair", text, settings: input.cliSettings });
      // A throwaway checkout of the app's branch has the app file the setup wrote.
      if (input.folder) {
        mkdirSync(path.join(input.folder, ".switchboard"), { recursive: true });
        writeFileSync(
          path.join(input.folder, ".switchboard", "app.json"),
          JSON.stringify(APP_FILE),
        );
      }
      reply = repairs.shift() ?? "The tests are right.";
    } else if (text.startsWith("The fix changed files outside")) {
      asked.push({ kind: "repair-fix", text });
      reply = "Put them back.";
    } else if (text.includes("app.json")) {
      asked.push({ kind: "setup-fix", text });
      reply = "Fixed.";
    } else if (text.startsWith("You are planning")) {
      asked.push({ kind: "plan", text });
      reply = plans.shift() ?? "";
    } else if (text.startsWith("An AI agent was building a goal")) {
      asked.push({ kind: "rewrite", text });
      reply = rewrites.shift() ?? "";
    } else if (/^(Write|Revise) the charter/.test(text)) {
      asked.push({ kind: "charter", text });
      reply = charters.shift() ?? "";
    } else if (text.startsWith("Judge whether an app")) {
      asked.push({ kind: "judge", text });
      reply = verdicts.shift() ?? "VERDICT: DONE";
    }
    yield { type: "text", text: reply };
  };
  return { script, asked, advised, tags, askedWith };
}

const plan = (title: string, goal = "Stops exist.\n\nDone when:\n- A stop can be added.") =>
  JSON.stringify({ title, goal, questions: [] });

interface GitOptions {
  /** Calls that fail, matched against "file args…", each a number of times. */
  failures?: { pattern: RegExp; times: number; output?: string }[];
  /** Issues GitHub has closed. */
  closed?: number[];
  /** What `git symbolic-ref --short HEAD` says the app's checkout has checked out. */
  branch?: string;
  /** What `git rev-parse HEAD origin/main` says in a setup's checkout. */
  revs?: string;
  /** The pull request's state on GitHub before anything merges it. */
  prState?: string;
  /** The files on the main branch, each ended by a NUL. */
  files?: string;
  /** The branches on GitHub, as `git for-each-ref` lists them. */
  heads?: string;
  /** Commits on an app's own branch that aren't on yours. */
  ahead?: number;
  /** What an app's final pull request, number 8, is on GitHub. */
  finalState?: string;
  /** The branches of pull requests merged into an app's own. */
  mergedHeads?: string[];
  /** The branch GitHub says the setup's pull request goes into. */
  setupInto?: string;
  /** What `git status` says the checks left changed in a setup's checkout, in turn. */
  changed?: string[];
  /** What `git rev-parse HEAD` says, in turn; `revs` once they run out. */
  headRevs?: string[];
  /** What `git diff --name-only` says, in turn; nothing once they run out. */
  diffs?: string[];
}

/** A pretend git and gh that records calls and keeps the issues it was asked to make. */
function fakeGit(options: GitOptions = {}) {
  const calls: { file: string; args: string[]; cwd: string; input?: string }[] = [];
  const issues = new Map<number, { title: string; body: string }>();
  let remote = false;
  // The new app's folder holds an uncommitted charter until the first commit.
  let dirty = true;
  /** The charter on GitHub: the one first pushed, then any a charter checkout pushes. */
  let charter: string | null = null;
  let next = 1;
  let merged = false;
  const failures = (options.failures ?? []).map((failure) => ({ ...failure }));
  const exec: Exec = async (file, args, { cwd, input }) => {
    calls.push({ file, args, cwd, input });
    const line = `${file} ${args.join(" ")}`;
    const failure = failures.find((entry) => entry.times > 0 && entry.pattern.test(line));
    if (failure) {
      failure.times -= 1;
      const output = failure.output ?? "refused";
      throw new ExecError(`${file} ${args[0]} failed: ${output}`, output);
    }
    const [first, second] = args;
    if (file === "git") {
      if (first === "show" && !second?.endsWith(":CHARTER.md")) return `This is ${second}\n`;
      if (first === "show") {
        charter ??= readFileSync(path.join(cwd, "CHARTER.md"), "utf8");
        return charter;
      }
      if (first === "symbolic-ref") return `${options.branch ?? "main"}\n`;
      if (first === "push" && cwd.includes("-charter-")) {
        charter = readFileSync(path.join(cwd, "CHARTER.md"), "utf8");
      }
      if (first === "remote") {
        if (!remote) throw new ExecError("git remote failed: no such remote", "");
        return "git@github.com:me/trip-planner.git\n";
      }
      if (first === "worktree" && second === "add") mkdirSync(args.at(-2) as string);
      if (first === "worktree" && second === "remove") {
        rmSync(args.at(-1) as string, { recursive: true, force: true });
      }
      if (first === "ls-files" || first === "ls-tree") {
        return options.files ?? "CHARTER.md\0package.json\0";
      }
      if (first === "status" && args.includes("--untracked-files=no")) {
        return options.changed?.shift() ?? "";
      }
      if (first === "status") return dirty ? "?? CHARTER.md\n" : "";
      if (first === "commit") dirty = false;
      if (first === "for-each-ref") return options.heads ?? "main ba5e\n";
      // The app's checkout is up to date with GitHub.
      if (first === "rev-list" && args.at(-1)?.startsWith("HEAD..")) return "0\n";
      if (first === "rev-list") return `${options.ahead ?? 3}\n`;
      if (first === "rev-parse" && args.length === 2 && options.headRevs?.length) {
        return `${options.headRevs.shift()}\n`;
      }
      if (first === "rev-parse") return options.revs ?? "c0ffee\nba5e\n";
      if (first === "diff" && args.includes("--name-only")) return options.diffs?.shift() ?? "";
      return "";
    }
    const final = "https://github.com/me/trip-planner/pull/8";
    if (first === "pr" && second === "create") {
      const own = args[args.indexOf("--base") + 1] === "main";
      return own ? `${final}\n` : "https://github.com/me/trip-planner/pull/7\n";
    }
    if (first === "pr" && second === "list") {
      return JSON.stringify((options.mergedHeads ?? []).map((headRefName) => ({ headRefName })));
    }
    if (first === "pr" && second === "view" && args[2] === final) {
      return JSON.stringify({ state: options.finalState ?? "OPEN" });
    }
    if (first === "pr" && second === "merge") merged = true;
    if (first === "pr" && second === "view") {
      const state = merged ? "MERGED" : (options.prState ?? "OPEN");
      return JSON.stringify({ state, baseRefName: options.setupInto });
    }
    if (first === "repo" && second === "create") {
      remote = true;
      return "https://github.com/me/trip-planner\n";
    }
    if (first === "repo" && second === "view") {
      return JSON.stringify({
        nameWithOwner: "me/trip-planner",
        url: "https://github.com/me/trip-planner",
        defaultBranchRef: { name: "main" },
      });
    }
    if (first === "issue" && second === "create") {
      const number = next++;
      issues.set(number, { title: args[args.indexOf("--title") + 1] ?? "", body: input ?? "" });
      return `https://github.com/me/trip-planner/issues/${number}\n`;
    }
    if (first === "issue" && second === "view") {
      const number = Number(args[2]);
      const state = options.closed?.includes(number) ? "CLOSED" : "OPEN";
      return JSON.stringify({ body: issues.get(number)?.body ?? "", state });
    }
    if (first === "issue" && second === "edit") {
      const issue = issues.get(Number(args[2]));
      if (issue) issue.body = input ?? "";
      return "";
    }
    return "";
  };
  const ran = (pattern: RegExp) =>
    calls.filter((call) => pattern.test(`${call.file} ${call.args.join(" ")}`));
  return { exec, calls, issues, ran, charter: () => charter };
}

/**
 * An `exec` that answers git calls matching `pattern` from a real repo holding `files`, and leaves
 * the rest to `exec`. The files are in its commit but not in its folder, so no file system gets to
 * change their names, and `git status` says they're deleted.
 */
function withRealFiles(exec: Exec, files: string[], pattern: RegExp): Exec {
  const repo = tempDir("apps-names-");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", input: "" });
  git("init", "--quiet");
  // Git's default, whatever your own settings are.
  git("config", "core.quotePath", "true");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  const blob = git("hash-object", "-w", "--stdin").trim();
  for (const file of files) git("update-index", "--add", "--cacheinfo", `100644,${blob},${file}`);
  const commit = git("commit-tree", git("write-tree").trim(), "-m", "Files").trim();
  git("update-ref", "HEAD", commit);
  git("update-ref", "refs/remotes/origin/main", commit);
  return async (file, args, options) =>
    file === "git" && pattern.test(args.join(" ")) ? git(...args) : exec(file, args, options);
}

type Outcome = Partial<Build> | null;

interface Setup {
  models?: Models;
  /** What each autopilot build ends as, in turn; merged once they run out. */
  builds?: Outcome[];
  /** What each check command gives, in turn per command; passing once they run out. */
  checks?: Record<string, CheckOutcome[]>;
  git?: GitOptions;
  config?: Partial<AppsConfig>;
  file?: string | null;
  /** Goals that may be in progress at once. */
  atOnce?: number;
  /** What came of asking Copilot to review the setup's pull request: no comments, unless given. */
  copilot?: { comments: CopilotComment[]; note: string };
}

const clock = { now: 1_800_000_000_000 };

function setup(options: Setup = {}) {
  const folder = tempDir("apps-");
  const efforts: Effort[] = ["low", "medium", "high", "xhigh"];
  const { script, asked, advised, tags, askedWith } = models(options.models ?? {});
  const backends = [
    makeBackend({ id: "builder", adapter: "claude-cli", model: "claude-opus-5-5", efforts }),
    makeBackend({ id: "other", adapter: "openai", model: "gpt-6", efforts }),
  ];
  const { adapters } = scriptedAdapters({ builder: script, other: script });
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
  const git = fakeGit(options.git);
  const builds = [...(options.builds ?? [])];
  const built: { repo: AutopilotRepo; issue: number; size?: GoalSize }[] = [];
  const checks = Object.fromEntries(
    Object.entries(options.checks ?? {}).map(([command, outcomes]) => [command, [...outcomes]]),
  );
  const checked: string[] = [];
  /** The pull requests Copilot was asked to review, at the commit asked about. */
  const reviewed: { url: string; sha: string; repo: string; base: string }[] = [];
  const config: AppsConfig = {
    folder,
    private: true,
    maxGoals: 40,
    goalTries: 3,
    // Today's behavior, planning after every merge, unless a test plans ahead.
    planAhead: 0,
    ...options.config,
  };
  const deps: OrchestratorDeps = {
    config,
    engine,
    ledger,
    sessions,
    autopilot: {
      buildIssue: async (repo, issue, options) => {
        built.push({ repo, issue, ...(options?.size && { size: options.size }) });
        const outcome = builds.length ? builds.shift() : { state: "merged" };
        return outcome ? ({ note: "", handback: null, ...outcome } as Build) : null;
      },
      reviewByCopilot: async (pr) => {
        reviewed.push(pr);
        return (
          options.copilot ?? { comments: [], note: "Copilot reviewed it and left no comments." }
        );
      },
    },
    exec: git.exec,
    runCheck: async (command) => {
      checked.push(command);
      return checks[command]?.shift() ?? { ok: true, code: 0, output: `${command} passed` };
    },
    file: options.file ?? null,
    worktrees: path.join(tempDir("apps-data-"), "worktrees"),
    env: {},
    now: () => clock.now,
    tickMs: 60 * 60_000,
    atOnce: options.atOnce,
  };
  const orchestrator = new Orchestrator(deps);
  const settle = async () => {
    await orchestrator.idle();
    return orchestrator.view().apps[0] as App;
  };
  const start = async (name = "Trip planner", charter = CHARTER) => {
    await orchestrator.create({ name, charter });
    return settle();
  };
  /** Starts one in a repo you already have: a folder that git thinks is a main checkout. */
  const yours = path.join(folder, "trip-app");
  const startInYours = async () => {
    mkdirSync(path.join(yours, ".git"), { recursive: true });
    await orchestrator.create({ name: "Trip sharing", charter: CHARTER, folder: yours });
    return settle();
  };
  /** Looks at waiting apps again once the wait after a first failure is over. */
  const retry = async () => {
    clock.now += 2 * 60_000;
    orchestrator.wake();
    return settle();
  };
  /** The stage of each call whose prompt starts with `start`, in order. */
  const stages = (start: string) =>
    tags.filter((tag) => tag.start.startsWith(start)).map((tag) => tag.stage);
  return {
    orchestrator,
    deps,
    git,
    asked,
    advised,
    tags,
    askedWith,
    stages,
    ledger,
    built,
    checked,
    reviewed,
    sessions,
    folder,
    yours,
    settle,
    start,
    startInYours,
    retry,
  };
}

const failing = (output: string): CheckOutcome[] => [{ ok: false, code: 1, output }];

test("an app goes from a charter to a repo, a setup, a merged goal and done", async () => {
  const { git, asked, built, checked, sessions, folder, start, tags, stages } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("1 failing: add a stop") },
  });
  const app = await start();

  assert.equal(app.step, "done");
  assert.match(app.note, /^Done: the acceptance tests pass, and builder judged/);
  const appFolder = path.join(folder, "trip-planner");
  assert.equal(app.folder, appFolder);
  assert.equal(
    readFileSync(path.join(appFolder, "CHARTER.md"), "utf8"),
    `# Trip planner\n\n${CHARTER}\n`,
  );

  // A private repo, made from the folder with the charter committed.
  assert.deepEqual(git.ran(/^gh repo create/)[0]?.args, [
    "repo",
    "create",
    "trip-planner",
    "--private",
    "--source",
    ".",
    "--remote",
    "origin",
    "--push",
  ]);
  assert.equal(app.repo, "me/trip-planner");
  assert.ok(git.ran(/^git commit -m Add the charter$/).length);

  // The setup ran as an agent session in the repo, read the app file and pushed to main.
  assert.deepEqual(app.checks, APP_FILE.checks);
  assert.equal(app.acceptance, APP_FILE.acceptance);
  assert.match(asked[0]?.text ?? "", new RegExp(`acceptance tests under ${LOCKED}`));
  assert.equal(sessions.list()[0]?.folder, appFolder);
  assert.match(sessions.list()[0]?.held ?? "", /setup of Trip planner is over/);
  assert.ok(git.ran(/^git push origin HEAD:refs\/heads\/main$/).length);

  // The first check failed on the acceptance tests, so a goal was planned from what it said.
  const planned = asked.find((entry) => entry.kind === "plan")?.text ?? "";
  assert.match(planned, /1 failing: add a stop/);
  assert.match(planned, /A trip planner for two\./);
  const issue = git.issues.get(1);
  assert.equal(issue?.title, "Add stops");
  assert.match(
    issue?.body ?? "",
    /\n## Goal\n\nStops exist\.\n\nDone when:\n- A stop can be added\./,
  );

  // Autopilot built it with the acceptance tests locked and merging on.
  assert.deepEqual(built, [
    {
      repo: {
        folder: appFolder,
        checks: APP_FILE.checks,
        locked: [LOCKED, ".switchboard/"],
        autoMerge: true,
      },
      issue: 1,
    },
  ]);
  assert.deepEqual(app.goals, [
    {
      issue: 1,
      title: "Add stops",
      url: "https://github.com/me/trip-planner/issues/1",
      tries: 0,
      state: "merged",
      sessionId: null,
      prUrl: null,
    },
  ]);
  // Each check runs the build checks, then the acceptance tests, in a throwaway checkout.
  assert.deepEqual(checked, ["npm ci", "npm test", ACCEPTANCE, "npm ci", "npm test", ACCEPTANCE]);
  const trees = git.ran(/^git worktree add --detach/).map((call) => call.args[3] as string);
  assert.equal(trees.length, 2);
  assert.ok(
    trees.every((tree) => !existsSync(tree)),
    "each check's checkout is removed",
  );
  assert.ok(asked.some((entry) => entry.kind === "judge"));

  // Each call is tagged with the app and its step, for the ledger.
  assert.deepEqual(stages("Set up this"), ["setup"]);
  assert.deepEqual(stages("You are planning"), ["plan"]);
  assert.deepEqual(stages("Judge whether an"), ["app check"]);
  assert.deepEqual([...new Set(tags.map((tag) => tag.job))], [appJob(app)]);
  assert.equal(appJob(app), `app:${app.id}`);
});

test("the Apps panel shows each app's total, its goals' builds included, from reported numbers", async () => {
  const { orchestrator, ledger, tags, start } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("1 failing: add a stop") },
  });
  const app = await start();
  const call = (job: string, inputTokens: number) =>
    ledger.record({
      ts: clock.now,
      account: "main",
      backend: "builder",
      task: "code",
      status: "ok",
      inputTokens,
      outputTokens: 10,
      usd: 0,
      weight: 1,
      latencyMs: 1,
      estimated: false,
      job,
      stage: "build",
    });
  call("build:me/trip-planner#1:123", 5000);
  call("build:me/trip-planner#99:123", 7000);
  const tokens = orchestrator.view().apps[0]?.tokens;
  assert.equal(tokens?.inputTokens, 5000, "goal #1's build, not #99's");
  assert.equal(tokens?.calls, 1);
  // The app's own calls reported nothing here, so they're counted rather than guessed.
  assert.equal(tokens?.unreported, tags.length);
  assert.ok(tags.length >= 3);
  assert.equal(app.id, orchestrator.view().apps[0]?.id);
});

test("the charter stays in the app's repo, not in the dashboard's saved apps", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { start } = setup({ file, models: { plans: [plan("Add stops")] } });
  await start();
  const saved = readFileSync(file, "utf8");
  assert.doesNotMatch(saved, /A trip planner for two/);
  assert.match(saved, /"step":"done"/);
});

test("the planner sizes each goal, and its build is told the size", async () => {
  const sized = JSON.stringify({
    goals: [{ title: "Fix the stop typo", goal: "Typo fixed.", size: "small" }],
  });
  const { asked, built, start } = setup({
    models: { plans: [sized] },
    checks: { [ACCEPTANCE]: failing("1 failing: fix the typo") },
  });
  const app = await start();

  const planned = asked.find((entry) => entry.kind === "plan")?.text ?? "";
  assert.match(planned, /"size": "small" \| "medium" \| "large"/);
  assert.equal(built[0]?.size, "small");
  assert.equal(app.goals[0]?.size, "small");
});

test("a goal that comes back to be refined waits for you, and isn't rewritten or built again", async () => {
  const { asked, built, start } = setup({
    models: {
      plans: [plan("Add stops")],
      rewrites: [JSON.stringify({ goal: "Stops exist, without maps.\n\nDone when:\n- A stop." })],
    },
    builds: [{ state: "refine-goal", handback: "The agent says the goal contradicts itself." }],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.step, "build");
  assert.equal(built.length, 1, "the goal isn't built again");
  assert.equal(asked.filter((entry) => entry.kind === "rewrite").length, 0, "nor rewritten");
  const [question] = app.questions;
  assert.equal(question?.kind, "charter");
  assert.equal(question?.blocking, true);
  assert.equal(question?.issue, 1);
  assert.match(question?.text ?? "", /^How should #1 Add stops go on\?/);
  // The question goes into the charter with your answer, so the build's words stay out of it.
  assert.doesNotMatch(question?.text ?? "", /contradicts itself/);
  assert.match(app.note, /#1.*The last build said: The agent says the goal contradicts itself\./);
  assert.equal(app.goals[0]?.handback, "The agent says the goal contradicts itself.");
});

/** Records the alerts apps raise, as a channel that is set would get them. */
function recordAlerts(deps: OrchestratorDeps) {
  const raised: { key: string; alert: Alert }[] = [];
  deps.alerts = {
    enabled: true,
    raise: async (key, alert) => {
      raised.push({ key, alert });
      return true;
    },
  };
  return raised;
}

test("a goal that waits for your answer alerts you once, with no charter or question text", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { orchestrator, deps, settle, start } = setup({
    file,
    models: { plans: [plan("Add stops")] },
    builds: [{ state: "refine-goal", handback: "The agent says the goal contradicts itself." }],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const raised = recordAlerts(deps);
  const app = await start();
  assert.deepEqual(raised, [
    {
      key: `app:${app.id}:${app.questions[0]?.id}`,
      alert: {
        title: `${app.repo} needs you`,
        message:
          "A question waits for your answer, and #1 can't go on until then. Answer in the dashboard's Apps panel.",
        link: `${app.url}/issues/1`,
      },
    },
  ]);
  const text = JSON.stringify(raised);
  for (const words of ["Add stops", "contradicts", "How should"]) {
    assert.ok(!text.includes(words), words);
  }

  orchestrator.wake();
  await settle();
  const restarted = new Orchestrator(deps);
  restarted.start();
  await restarted.idle();
  restarted.stop();
  assert.equal(raised.length, 1, "neither the next look nor a restart alerts again");
});

test("questions asked together that hold up the whole app send one alert", async () => {
  const { deps, start } = setup({
    models: { plans: [JSON.stringify({ questions: ["Which currency?", "Which maps?"] })] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const raised = recordAlerts(deps);
  const app = await start();
  assert.deepEqual(
    app.questions.map((question) => question.blocking),
    [true, true],
  );
  assert.deepEqual(
    raised.map(({ alert }) => [alert.message, alert.link]),
    [
      [
        "2 questions wait for your answer, and it can't go on until then. Answer in the dashboard's Apps panel.",
        app.url,
      ],
    ],
  );
});

test("a question the app can work around doesn't alert", async () => {
  const { deps, start } = setup({
    models: {
      plans: [JSON.stringify({ title: "Add stops", goal: "G.", questions: ["Which currency?"] })],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const raised = recordAlerts(deps);
  const app = await start();
  assert.equal(app.questions[0]?.blocking, false);
  assert.deepEqual(raised, []);
});

test("a question asked while alerts were off, or the app was paused, alerts once it can", async () => {
  const { orchestrator, deps, settle, start } = setup({
    models: { plans: [plan("Add stops")] },
    builds: [{ state: "refine-goal", handback: "It needs a decision." }],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.questions[0]?.blocking, true);
  orchestrator.setPaused(app.id, true);
  const raised = recordAlerts(deps);
  orchestrator.wake();
  await settle();
  assert.equal(raised.length, 0, "you paused it, so it isn't waiting for you");
  orchestrator.setPaused(app.id, false);
  await settle();
  assert.equal(raised.length, 1);
});

test("once you answer, a goal that came back is rewritten from the charter and built again", async () => {
  const { orchestrator, git, asked, askedWith, built, settle, start, stages } = setup({
    models: {
      plans: [plan("Add stops")],
      rewrites: [JSON.stringify({ goal: "Stops exist, without maps.\n\nDone when:\n- A stop." })],
    },
    builds: [{ state: "refine-goal", handback: "other judged the goal can't be met as written." }],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const waiting = await start();
  orchestrator.answer(waiting.id, waiting.questions[0]?.id, "Leave maps out for now.");
  const app = await settle();
  assert.equal(app.step, "done");
  assert.equal(built.length, 2);
  const rewrite = asked.find((entry) => entry.kind === "rewrite")?.text ?? "";
  assert.match(rewrite, /Why it came back: other judged the goal can't be met as written\./);
  assert.match(rewrite, /The goal of #1 Add stops:\n\nStops exist\./);
  assert.match(rewrite, /Leave maps out for now\./, "the rewrite reads your answer");
  assert.deepEqual(stages("An AI agent"), ["rewrite"]);
  // What decides what gets built or merged is asked at high effort.
  assert.deepEqual(askedWith.get("plan"), {
    effort: "high",
    replySchema: planSchema({ ahead: 0, queued: 0 }),
  });
  assert.deepEqual(askedWith.get("rewrite"), { effort: "high", replySchema: REWRITE_SCHEMA });
  assert.deepEqual(askedWith.get("app check"), { effort: "high", replySchema: undefined });
  assert.match(git.issues.get(1)?.body ?? "", /## Goal\n\nStops exist, without maps\./);
  assert.equal(app.goals[0]?.tries, 1);
  assert.equal(app.goals[0]?.handback, null);
});

test("a rewritten goal's new size replaces the planner's, through a restart and into its next build", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const sized = (size: string) =>
    JSON.stringify({ goals: [{ title: "Add stops", goal: "Stops exist.", size }] });
  const first = setup({
    file,
    models: {
      plans: [sized("large")],
      rewrites: [JSON.stringify({ goal: "One stop exists.", size: "small" })],
    },
    // Built once and handed back, then rewritten while no build slot is free.
    builds: [{ state: "refine-goal", handback: "It can't be met." }, null],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const waiting = await first.start();
  assert.equal(waiting.goals[0]?.size, "large");
  first.orchestrator.answer(waiting.id, waiting.questions[0]?.id, "One stop will do.");
  const rewritten = await first.settle();
  assert.equal(rewritten.goals[0]?.handback, null);
  assert.equal(rewritten.goals[0]?.size, "small");
  first.orchestrator.stop();

  clock.now += 2 * 60_000;
  const restarted = new Orchestrator({ ...first.deps, file });
  restarted.start();
  await restarted.idle();
  restarted.stop();
  assert.equal(restarted.view().apps[0]?.step, "done");
  assert.deepEqual(
    first.built.map((build) => build.size),
    ["large", "small", "small"],
  );
});

test("a rewrite with no size, or one it doesn't know, keeps the size the goal had", async () => {
  // A goal with no size is also what a version before sizes saved.
  for (const planned of ["large", undefined]) {
    for (const size of [undefined, "huge", null]) {
      const { orchestrator, built, settle, start } = setup({
        models: {
          plans: [
            JSON.stringify({ goals: [{ title: "Add stops", goal: "Stops.", size: planned }] }),
          ],
          rewrites: [JSON.stringify({ goal: "One stop.", size })],
        },
        builds: [{ state: "refine-goal", handback: "It can't be met." }],
        checks: { [ACCEPTANCE]: failing("not yet") },
      });
      const waiting = await start();
      orchestrator.answer(waiting.id, waiting.questions[0]?.id, "One stop will do.");
      const app = await settle();
      const about = `planned ${planned}, rewritten ${size}`;
      assert.equal(app.step, "done", about);
      assert.equal(app.goals[0]?.size, planned, about);
      assert.deepEqual(
        built.map((build) => build.size),
        [planned, planned],
        about,
      );
    }
  }
});

test("a rewrite is asked for the goal's size with the same guidance as a plan", () => {
  const guidance = (prompt: string) =>
    prompt.split("\n").filter((line) => line.startsWith('- "size":'));
  const planned = planPrompt({ name: "A", charter: "C", goals: [], findings: null, files: "" });
  const rewrite = rewritePrompt({ charter: "C", issue: 1, title: "T", goal: "G", reason: "R" });
  assert.match(rewrite, /"size": "small" \| "medium" \| "large"/);
  assert.equal(guidance(rewrite).length, 1);
  assert.deepEqual(guidance(rewrite), guidance(planned));
});

test("a goal that comes back again after its rewrite waits for you again", async () => {
  const { orchestrator, asked, built, settle, start } = setup({
    models: {
      plans: [plan("Add stops")],
      rewrites: [JSON.stringify({ goal: "Stops exist, without maps.\n\nDone when:\n- A stop." })],
    },
    builds: [
      { state: "refine-goal", handback: "It can't be met." },
      { state: "refine-goal", handback: "It still can't be met." },
    ],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const first = await start();
  orchestrator.answer(first.id, first.questions[0]?.id, "Leave maps out.");
  const app = await settle();
  assert.equal(built.length, 2);
  assert.equal(asked.filter((entry) => entry.kind === "rewrite").length, 1);
  const open = app.questions.filter((question) => !question.answered);
  assert.equal(open.length, 1);
  assert.equal(open[0]?.issue, 1);
  assert.match(app.note, /The last build said: It still can't be met\./);
});

const REPORT = "acceptance/test_keys.py: the ID regex matches //127 in the host, not an ID.";
const lockedBuild: Outcome = {
  state: "refine-goal",
  handback: `The agent says a locked test is wrong: ${REPORT}`,
  lockedTest: REPORT,
};

test("a build that says a locked test is wrong has an agent fix it, and the goal is built again", async () => {
  const { git, asked, built, start } = setup({
    models: {
      plans: [plan("Add stops")],
      repairs: ["Fixed the regex in acceptance/test_keys.py to match only the path."],
    },
    builds: [lockedBuild],
    git: { diffs: ["", "acceptance/test_keys.py\n"] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(app.questions, [], "nothing is asked of you");
  assert.equal(built.length, 2);
  assert.equal(asked.filter((entry) => entry.kind === "rewrite").length, 0);
  const repairs = asked.filter((entry) => entry.kind === "repair");
  assert.equal(repairs.length, 1);
  // Its CLI cuts the output of the app's checks short, which the first setup only had to write.
  const folder = app.folder ?? "";
  const [first] = asked.filter((entry) => entry.kind === "setup");
  assert.deepEqual(first?.settings, unattendedSettings([], folder));
  assert.deepEqual(repairs[0]?.settings, unattendedSettings(APP_FILE.checks, folder));
  assert.match(repairs[0]?.text ?? "", /^Builds of Trip planner say that some of its acceptance/);
  assert.match(repairs[0]?.text ?? "", /- #1 Add stops: acceptance\/test_keys\.py: the ID regex/);
  assert.match(repairs[0]?.text ?? "", /in the repo's main checkout/);
  assert.match(repairs[0]?.text ?? "", /Never loosen a test/);
  assert.equal(git.ran(/^git push origin HEAD:refs\/heads\/main$/).length, 2, "setup and fix");
  assert.equal(app.goals[0]?.handback, null);
  assert.equal(app.goals[0]?.repairs, 1);
  assert.equal(app.goals[0]?.tries, 0, "a fixed test doesn't use up a try");
  assert.deepEqual(app.repairs, []);
});

test("a locked test the agent finds right has the goal rewritten with its reasons, not asked about", async () => {
  const { asked, built, start } = setup({
    models: {
      plans: [plan("Add stops")],
      repairs: ["The test is right: the charter asks for a 404 on another user's trip."],
      rewrites: [JSON.stringify({ goal: "Trips 404 for others.\n\nDone when:\n- A 404." })],
    },
    builds: [lockedBuild],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(app.questions, []);
  assert.equal(built.length, 2);
  const rewrite = asked.find((entry) => entry.kind === "rewrite")?.text ?? "";
  assert.match(rewrite, /Why it came back: The agent says a locked test is wrong: acceptance/);
  assert.match(rewrite, /kept them as they are: The test is right: the charter asks for a 404/);
  assert.equal(app.goals[0]?.tries, 1);
});

test("a goal whose builds keep saying a locked test is wrong comes to you after two checks", async () => {
  const rewritten = JSON.stringify({ goal: "Stops exist.\n\nDone when:\n- A stop." });
  const { asked, built, start } = setup({
    models: { plans: [plan("Add stops")], rewrites: [rewritten, rewritten] },
    builds: [lockedBuild, lockedBuild, lockedBuild],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(built.length, 3);
  assert.equal(asked.filter((entry) => entry.kind === "repair").length, 2);
  const open = app.questions.filter((question) => !question.answered);
  assert.equal(open.length, 1);
  assert.match(open[0]?.text ?? "", /^How should #1 Add stops go on\?/);
});

test("a fix of the locked tests that changes anything else goes back to its agent", async () => {
  const { asked, start } = setup({
    models: { plans: [plan("Add stops")], repairs: ["Fixed it."] },
    builds: [lockedBuild],
    git: {
      diffs: [
        "src/app.ts\0acceptance/test_keys.py\0",
        "acceptance/test_keys.py\0",
        "acceptance/test_keys.py\n",
      ],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.step, "done", app.note);
  const fix = asked.find((entry) => entry.kind === "repair-fix")?.text ?? "";
  assert.match(
    fix,
    /^The fix changed files outside acceptance\/ and \.switchboard\/: src\/app\.ts\./,
  );
});

test("in a repo of yours, a fix of the locked tests merges by its own pull request", async () => {
  const { git, asked, built, startInYours } = setup({
    models: { plans: [plan("Share a trip")], repairs: ["Fixed the regex."] },
    builds: [lockedBuild],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(app.questions, []);
  assert.equal(built.length, 2);
  const repair = asked.find((entry) => entry.kind === "repair")?.text ?? "";
  assert.match(repair, /You're in a worktree of the branch this work is built on\./);
  const titles = git.ran(/^gh pr create/).map(({ args }) => args[args.indexOf("--title") + 1]);
  // Then the app's own pull request into your main branch, once it's done.
  assert.deepEqual(titles, [
    "Set up Trip sharing",
    "Fix Trip sharing's acceptance tests",
    "Trip sharing",
  ]);
  const body = git.ran(/^gh pr create/)[1]?.input ?? "";
  assert.match(body, /^Fixes acceptance tests that builds of Trip sharing said were wrong/);
  assert.match(body, /Fixed the regex\./);
});

test("a goal saved waiting for you over a locked test goes to an agent after a restart", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const first = setup({
    file,
    models: { plans: [plan("Add stops")] },
    builds: [
      {
        state: "refine-goal",
        handback: "The agent says the goal can't be met as written: fix acceptance/test_keys.py",
      },
    ],
    git: { diffs: ["", "acceptance/test_keys.py\n"] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const waiting = await first.start();
  assert.equal(waiting.questions.length, 1, "an older build asked you");
  first.orchestrator.stop();

  const restarted = new Orchestrator({ ...first.deps, file });
  restarted.start();
  await restarted.idle();
  const app = restarted.view().apps[0] as App;
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(app.questions, []);
  assert.equal(first.asked.filter((entry) => entry.kind === "repair").length, 1);
  assert.equal(first.built.length, 2);
  restarted.stop();
});

test("a goal's build session says where to answer once the build is over", async () => {
  const { orchestrator, deps, sessions, settle, start } = setup({
    models: {
      plans: [plan("Add stops")],
      rewrites: [JSON.stringify({ goal: "Stops exist, without maps.\n\nDone when:\n- A stop." })],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const over = "Autopilot's build of issue #1 is over, so this session is read-only.";
  const sealed = () => {
    const { id } = sessions.create(null);
    sessions.hold(id, "Autopilot is building issue #1 here.");
    sessions.seal(id, over);
    return id;
  };
  const cameBack = sealed();
  const merged = sealed();
  const outcomes: Partial<Build>[] = [
    {
      state: "refine-goal",
      handback: "The agent says the goal needs a decision.",
      sessionId: cameBack,
    },
    { state: "merged", sessionId: merged },
  ];
  deps.autopilot.buildIssue = async () =>
    ({ note: "", handback: null, ...outcomes.shift() }) as Build;

  const waiting = await start();
  assert.equal(waiting.questions[0]?.kind, "charter");
  assert.equal(
    sessions.get(cameBack).held,
    `${over} Trip planner goes on from the Apps panel, where anything it needs from you waits. Answering a charter question there adds your answer to the charter.`,
  );
  assert.equal(sessions.get(cameBack).sealed, true);
  assert.throws(() => sessions.send(cameBack, { text: "Use Python" }), /read-only/);

  orchestrator.answer(waiting.id, waiting.questions[0]?.id, "Use Python.");
  assert.equal((await settle()).step, "done");
  // A merged goal needs nothing from you.
  assert.equal(sessions.get(merged).held, over);
});

test("what the charter can't settle comes to you, and your answer goes into the charter", async () => {
  const { orchestrator, git, asked, built, settle, start } = setup({
    models: {
      plans: [plan("Add stops")],
      rewrites: [
        JSON.stringify({ question: "Should stops have times?" }),
        JSON.stringify({ goal: "Stops with times.\n\nDone when:\n- A stop has a time." }),
      ],
    },
    builds: [{ state: "refine-goal", handback: "The agent says the goal needs a decision." }],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const cameBack = await start();
  orchestrator.answer(cameBack.id, cameBack.questions[0]?.id, "Keep it small.");
  const waiting = await settle();
  assert.equal(waiting.step, "build");
  assert.match(waiting.note, /^Waiting for you: Should stops have times\?/);
  const question = waiting.questions.find((entry) => !entry.answered);
  assert.equal(question?.kind, "charter");
  assert.equal(built.length, 1, "nothing more is built while it waits");

  assert.throws(() => orchestrator.answer(waiting.id, question?.id, "  "), AppError);
  orchestrator.answer(waiting.id, question?.id, "Yes, a start time.");
  const app = await settle();
  assert.equal(app.step, "done");
  // Written from a throwaway checkout of main and pushed, not in the app's own checkout.
  assert.match(
    git.charter() ?? "",
    /\n## Decisions\n\n- \*\*How should #1 Add stops go on\?[^\n]*\*\* Keep it small\.\n- \*\*Should stops have times\?\*\* Yes, a start time\.\n$/,
  );
  assert.equal(
    readFileSync(path.join(app.folder, "CHARTER.md"), "utf8").includes("Decisions"),
    false,
  );
  const pushed = git
    .ran(/^git push origin HEAD:refs\/heads\/main$/)
    .filter((call) => call.cwd.includes("-charter-"));
  assert.equal(pushed.length, 2, "each answer is pushed before the step that reads it");
  assert.equal(existsSync(pushed[0]!.cwd), false, "the charter checkout is removed");
  assert.ok(git.ran(/^git commit -m Add your answers to the charter$/).length);
  assert.deepEqual(app.decisions, [], "the answer isn't kept once it's in the charter");
  // The rewrite after your answer read the charter with it.
  const rewrites = asked.filter((entry) => entry.kind === "rewrite");
  assert.match(rewrites[1]?.text ?? "", /Yes, a start time\./);
});

test("a question that doesn't block the plan is asked while the goal is built", async () => {
  const { start } = setup({
    models: {
      plans: [
        JSON.stringify({
          title: "Add stops",
          goal: "Stops exist.\n\nDone when:\n- A stop.",
          questions: ["Which currency for costs?"],
        }),
      ],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.step, "done");
  assert.equal(app.goals.length, 1);
  assert.deepEqual(
    app.questions.map((question) => [question.text, question.blocking, question.answered]),
    [["Which currency for costs?", false, false]],
  );
});

test("a setup that needs a decision asks you before going on", async () => {
  const { orchestrator, asked, settle, start } = setup({
    models: {
      setup: [
        { reply: "CHARTER QUESTION: Web or mobile?", writeAppFile: false },
        { reply: "Set up a web app." },
      ],
      plans: [plan("Add stops")],
    },
  });
  const waiting = await start();
  assert.equal(waiting.step, "scaffold");
  assert.equal(waiting.questions[0]?.text, "Web or mobile?");
  orchestrator.answer(waiting.id, waiting.questions[0]?.id, "Web.");
  const app = await settle();
  assert.equal(app.step, "done");
  assert.equal(asked.filter((entry) => entry.kind === "setup").length, 2);
});

test("a secret in a charter question or its answer doesn't go into the charter", async () => {
  const { orchestrator, deps, git, settle, startInYours } = setup({
    models: {
      setup: [
        { reply: "CHARTER QUESTION: Why did notes --token s3cret fail?", writeAppFile: false },
        { reply: "Set up." },
      ],
    },
  });
  deps.clean = (text) => text.replaceAll("s3cret", "[key]");
  const waiting = await startInYours();
  orchestrator.answer(waiting.id, waiting.questions[0]?.id, "Drop s3cret.");
  const app = await settle();
  assert.equal(app.step, "done", app.note);
  assert.match(
    git.charter() ?? "",
    /- \*\*Why did notes --token \[key\] fail\?\*\* Drop \[key\]\.\n$/,
  );
  assert.ok(!JSON.stringify(app).includes("s3cret"));
});

test("a setup that leaves no app file is told once, then the step fails", async () => {
  const { asked, start } = setup({
    models: { setup: [{ reply: "Done.", writeAppFile: false }] },
  });
  const app = await start();
  assert.equal(app.step, "scaffold");
  assert.equal(asked.filter((entry) => entry.kind === "setup-fix").length, 1);
  assert.equal(app.failures, 1);
  assert.match(
    app.note,
    /The setup step failed: \.switchboard.app\.json is missing\. Trying again in 2 minutes\./,
  );
});

test("a failing step is retried after a wait, then comes to you", async () => {
  const { orchestrator, git, settle, start } = setup({
    git: { failures: [{ pattern: /^gh repo create/, times: 9 }] },
  });
  let app = await start();
  assert.equal(app.failures, 1);
  assert.match(app.note, /Trying again in 2 minutes/);
  orchestrator.wake();
  assert.equal((await settle()).failures, 1, "not before its wait is over");
  clock.now += 2 * 60_000;
  orchestrator.wake();
  app = await settle();
  assert.equal(app.failures, 2);
  clock.now += 4 * 60_000;
  orchestrator.wake();
  app = await settle();
  assert.equal(app.failures, 0);
  const [question] = app.questions;
  assert.equal(question?.kind, "retry");
  assert.match(
    question?.text ?? "",
    /The repo step failed: gh repo failed: refused, 3 times in a row/,
  );
  assert.equal(git.ran(/^gh repo create/).length, 3);

  git.calls.length = 0;
  orchestrator.answer(app.id, question?.id, "");
  await settle();
  assert.equal(git.ran(/^gh repo create/).length, 1, "answering tries it again");
});

test("a build that can't start waits for a free slot", async () => {
  const { orchestrator, built, settle, start } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    builds: [null],
  });
  let app = await start();
  assert.equal(app.step, "build");
  assert.match(app.note, /waits for a free build slot/);
  clock.now += 2 * 60_000;
  orchestrator.wake();
  app = await settle();
  assert.equal(app.step, "done");
  assert.equal(built.length, 2);
});

test("a goal that keeps failing to build comes to you, and an answer starts its tries over", async () => {
  const stopped = { state: "needs-you" as const, note: "The agent's run failed." };
  const { orchestrator, built, settle, start } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    builds: [stopped, stopped, stopped],
    config: { goalTries: 3 },
  });
  let app = await start();
  for (let wait = 0; wait < 2; wait += 1) {
    clock.now += 2 * 60_000;
    orchestrator.wake();
    app = await settle();
  }
  assert.equal(built.length, 3);
  const [question] = app.questions;
  assert.equal(question?.kind, "retry");
  assert.match(question?.text ?? "", /#1 Add stops didn't build after 3 tries/);
  orchestrator.answer(app.id, question?.id, "");
  app = await settle();
  assert.equal(app.step, "done");
  assert.equal(app.goals[0]?.state, "merged");
});

test("a build you stopped isn't built again by itself, and waits for you to start it", async () => {
  const stopped = {
    state: "needs-you" as const,
    note: "The build was stopped. Its work so far is on the local branch `switchboard/1-add-stops`.",
    stopped: true,
  };
  const { orchestrator, built, settle, start } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    builds: [stopped],
    config: { goalTries: 3 },
  });
  let app = await start();
  assert.equal(built.length, 1);
  const [question] = app.questions;
  assert.equal(question?.kind, "retry");
  assert.equal(question?.blocking, true);
  assert.equal(question?.issue, 1);
  assert.match(
    question?.text ?? "",
    /#1 Add stops was stopped by hand\. Answer to build it again\./,
  );
  assert.equal(app.goals[0]?.tries, 0, "a stop isn't a try");
  for (let wait = 0; wait < 3; wait += 1) {
    clock.now += 10 * 60_000;
    orchestrator.wake();
    app = await settle();
  }
  assert.equal(built.length, 1, "not built again until you answer");
  orchestrator.answer(app.id, question?.id, "");
  app = await settle();
  assert.equal(built.length, 2);
  assert.equal(app.step, "done");
  assert.equal(app.goals[0]?.state, "merged");
});

test("a goal waiting for a model to judge it isn't a try and asks nothing, then builds once one is free", async () => {
  const waiting = {
    state: "needs-you" as const,
    note: "The goal wasn't checked.",
    noJudge: "no model is free to take it",
  };
  const { orchestrator, built, settle, start } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    // More waits than it has tries.
    builds: [waiting, waiting, waiting, waiting],
    config: { goalTries: 3 },
  });
  let app = await start();
  assert.match(
    app.note,
    /#1 passes its checks and waits for a model to check its goal: no model is free to take it\. Autopilot looks again every 10 minutes\./,
  );
  // Not before the wait is over.
  clock.now += 2 * 60_000;
  orchestrator.wake();
  app = await settle();
  assert.equal(built.length, 1);
  for (let wait = 0; wait < 4; wait += 1) {
    clock.now += 10 * 60_000;
    orchestrator.wake();
    app = await settle();
  }
  assert.equal(built.length, 5);
  assert.deepEqual(app.questions, [], "nothing to answer: trying again can't free a judge");
  assert.equal(app.step, "done");
  assert.equal(app.goals[0]?.state, "merged");
});

test("the judge's findings go to the next plan when the acceptance tests pass but more is due", async () => {
  const { asked, start } = setup({
    models: {
      plans: [plan("Add stops"), plan("Add sharing")],
      verdicts: ["VERDICT: NOT DONE\n- Sharing a trip is missing.", "VERDICT: DONE"],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.step, "done");
  assert.equal(app.goals.length, 2);
  const plans = asked.filter((entry) => entry.kind === "plan");
  assert.match(
    plans[1]?.text ?? "",
    /judged that the app doesn't meet its charter yet:\n\n- Sharing a trip is missing\./,
  );
  assert.match(plans[1]?.text ?? "", /#1 Add stops \(merged\)/);
});

/** Text too long for anywhere it's shown, with a first and a last line to look for. */
const LONG_TEXT = `- The first point.\n${"- A minor point.\n".repeat(1_000)}- The last point.`;

test("long charter findings keep their start for the next plan, and check output its end", async () => {
  const { asked, start } = setup({
    models: {
      plans: [plan("Add stops"), plan("Add sharing")],
      verdicts: [`VERDICT: NOT DONE\n${LONG_TEXT}`, "VERDICT: DONE"],
    },
    checks: { [ACCEPTANCE]: failing(LONG_TEXT) },
  });
  const app = await start();
  assert.equal(app.step, "done", app.note);
  const [output = "", findings = ""] = asked
    .filter((entry) => entry.kind === "plan")
    .map((entry) => entry.text);
  assert.match(output, /The end of its output:\n\n…[^]*- The last point\./);
  assert.doesNotMatch(output, /The first point/);
  assert.match(findings, /doesn't meet its charter yet:\n\n- The first point\.\n/);
  assert.doesNotMatch(findings, /The last point/);
});

test("the judge is shown the end of long acceptance test output", () => {
  const text = appCheckPrompt({ charter: CHARTER, goals: [], output: LONG_TEXT, files: "" });
  assert.match(text, /- The last point\./);
  assert.doesNotMatch(text, /The first point/);
});

test("long reasons for keeping a locked test keep their start in the goal's rewrite", async () => {
  const { asked, start } = setup({
    models: {
      plans: [plan("Add stops")],
      repairs: [LONG_TEXT],
      rewrites: [JSON.stringify({ goal: "Trips 404 for others.\n\nDone when:\n- A 404." })],
    },
    builds: [lockedBuild],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.step, "done", app.note);
  const rewrite = asked.find((entry) => entry.kind === "rewrite")?.text ?? "";
  assert.match(rewrite, /kept them as they are: - The first point\.\n/);
  assert.doesNotMatch(rewrite, /The last point/);
});

test("a long summary of a locked tests' fix keeps its start in the pull request", async () => {
  const { git, startInYours } = setup({
    models: { plans: [plan("Share a trip")], repairs: [LONG_TEXT] },
    builds: [lockedBuild],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  const body = git.ran(/^gh pr create/)[1]?.input ?? "";
  assert.match(body, /the goals they held go on\.\n\n- The first point\.\n/);
  assert.doesNotMatch(body, /The last point/);
});

test("an app that runs out of goals asks you before filing more", async () => {
  const { orchestrator, settle, start } = setup({
    models: { plans: [plan("Add stops"), plan("Add sharing")] },
    checks: { [ACCEPTANCE]: [...failing("not yet"), ...failing("still not")] },
    config: { maxGoals: 1 },
  });
  // The first goal merged; the next check still fails, and the cap is reached.
  let app = await start();
  assert.equal(app.goals.length, 1);
  assert.equal(app.step, "plan");
  const [question] = app.questions;
  assert.equal(question?.kind, "goals");
  orchestrator.answer(app.id, question?.id, "");
  app = await settle();
  assert.equal(app.maxGoals, 2);
  assert.equal(app.goals.length, 2);
});

test("a paused app finishes its step and starts no other; a done app can be checked again", async () => {
  const { orchestrator, asked, settle, start } = setup({
    models: { plans: [plan("Add stops")] },
  });
  const done = await start();
  assert.equal(done.step, "done");
  assert.equal(asked.filter((entry) => entry.kind === "judge").length, 1);
  assert.throws(() => orchestrator.setPaused("nope", true), AppError);
  orchestrator.setPaused(done.id, true);
  assert.throws(() => orchestrator.recheck("nope"), AppError);
  orchestrator.recheck(done.id);
  let app = await settle();
  assert.equal(app.step, "check", "paused, so the check waits");
  orchestrator.setPaused(done.id, false);
  app = await settle();
  assert.equal(app.step, "done");
  assert.equal(asked.filter((entry) => entry.kind === "judge").length, 2);
});

test("a new app needs a name, a charter and a folder no one uses", async () => {
  const { orchestrator, folder } = setup();
  for (const input of [
    { name: "", charter: CHARTER },
    { name: "x".repeat(61), charter: CHARTER },
    { name: "Trip", charter: " " },
    { name: 5, charter: CHARTER },
  ]) {
    await assert.rejects(
      async () => orchestrator.create(input),
      (error: AppError) => error.status === 400,
    );
  }
  mkdirSync(path.join(folder, "taken"));
  await assert.rejects(
    async () => orchestrator.create({ name: "Taken", charter: CHARTER }),
    (error: AppError) => error.status === 409,
  );
  assert.equal(existsSync(path.join(folder, "trip")), false);
});

test("a restart picks an app up at the step it was on", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const first = setup({
    file,
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    builds: [null],
  });
  const waiting = await first.start();
  assert.equal(waiting.step, "build");
  first.orchestrator.stop();

  const restarted = new Orchestrator({ ...first.deps, file });
  restarted.start();
  await restarted.idle();
  assert.equal(restarted.view().apps[0]?.step, "build", "still waiting for a build slot");
  clock.now += 2 * 60_000;
  restarted.wake();
  await restarted.idle();
  // It goes on from the build step: the slot frees, the goal merges and the app is checked.
  assert.equal(restarted.view().apps[0]?.step, "done");
  assert.equal(first.built.length, 2);
  restarted.stop();
});

test("an app whose checkout has another branch checked out won't set up from it", async () => {
  const { git, start } = setup({ git: { branch: "switchboard/3-add-stops" } });
  const app = await start();
  assert.equal(app.step, "scaffold");
  assert.match(
    app.note,
    /has switchboard\/3-add-stops checked out, not main\. Check out main there/,
  );
  assert.equal(git.ran(/^git push origin HEAD:refs\/heads\/main$/).length, 0);
});

test("a planned goal's own headings are made smaller, so the whole goal stays in its section", async () => {
  const { git, start } = setup({
    models: { plans: [plan("Add stops", "Stops exist.\n\n## Done when\n- A stop can be added.")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  await start();
  assert.match(
    git.issues.get(1)?.body ?? "",
    /## Goal\n\nStops exist\.\n\n### Done when\n- A stop can be added\./,
  );
});

test("a repo name you already use on GitHub is skipped for the next free one", async () => {
  const { git, start } = setup({
    git: {
      failures: [
        {
          pattern: /^gh repo create trip-planner /,
          times: 1,
          output: "Name already exists on this account",
        },
      ],
    },
  });
  const app = await start();
  assert.equal(app.failures, 0);
  assert.deepEqual(
    git.ran(/^gh repo create/).map((call) => call.args[2]),
    ["trip-planner", "trip-planner-2"],
  );
});

test("a goal whose issue was closed goes back to checking the app, not to a build", async () => {
  const { built, start } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    git: { closed: [1] },
  });
  const app = await start();
  assert.equal(built.length, 0);
  assert.equal(app.goals[0]?.state, "closed");
  assert.equal(app.step, "done");
});

test("a question already asked isn't asked again, and the planner is told it's waiting", async () => {
  const withQuestion = (title: string) =>
    JSON.stringify({ title, goal: "G.\n\nDone when:\n- x", questions: ["Which currency?"] });
  const { asked, start } = setup({
    models: { plans: [withQuestion("Add stops"), withQuestion("Add costs")] },
    checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b")] },
  });
  const app = await start();
  assert.equal(app.questions.length, 1);
  const plans = asked.filter((entry) => entry.kind === "plan");
  assert.match(
    plans[1]?.text ?? "",
    /Questions already put to the author[^\n]*\n\n- Which currency\?/,
  );
});

const currencyPlan = JSON.stringify({
  title: "Add stops",
  goal: "G.",
  questions: ["Which currency?"],
});

test("a question for you is laid out as options with a recommendation", async () => {
  const { advised, askedWith, start, stages } = setup({
    models: { plans: [currencyPlan], advice: [JSON.stringify(ADVICE)] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  const [question] = app.questions;
  const { by, ...advice } = question?.advice ?? { by: "" };
  assert.deepEqual(advice, ADVICE);
  assert.ok(["builder", "other"].includes(by), "it says which model gave it");
  assert.equal(advised.length, 1);
  assert.match(advised[0] ?? "", /The question: Which currency\?/);
  assert.match(advised[0] ?? "", /A trip planner for two\./, "it reads the charter");
  assert.deepEqual(stages("Help the author"), ["advice"]);
  assert.deepEqual(askedWith.get("advice"), {
    effort: "medium",
    replySchema: CHARTER_ADVICE_SCHEMA,
  });
});

test("an app waiting on you says what you're deciding once the options are in", async () => {
  const decision = "Whether the app runs in a browser or on a phone";
  const { start } = setup({
    models: {
      setup: [{ reply: "CHARTER QUESTION: Web or mobile?", writeAppFile: false }],
      advice: [JSON.stringify({ ...ADVICE, decision })],
    },
  });
  const waiting = await start();
  assert.equal(waiting.step, "scaffold");
  assert.equal(waiting.questions[0]?.text, "Web or mobile?", "the question itself is kept");
  assert.equal(waiting.note, `Waiting for you: ${decision}`);
});

test("the options for a goal that came back read why its build came back", async () => {
  const { advised, start } = setup({
    models: { plans: [plan("Add stops")] },
    builds: [{ state: "refine-goal", handback: "The agent says the goal contradicts itself." }],
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  await start();
  assert.ok(advised.length >= 1);
  assert.match(advised[0] ?? "", /about the goal #1 Add stops/);
  assert.match(advised[0] ?? "", /came back: The agent says the goal contradicts itself\./);
});

test("a question no model could lay out is still answered in your own words, and not retried", async () => {
  const { orchestrator, advised, settle, start } = setup({
    models: { plans: [currencyPlan], advice: ["Euros, probably."] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  let app = await start();
  assert.equal(app.questions[0]?.advice, null);
  const tries = advised.length;
  assert.ok(tries >= 1);
  orchestrator.wake();
  app = await settle();
  assert.equal(advised.length, tries, "it isn't asked again");
  orchestrator.answer(app.id, app.questions[0]?.id, "Euros.");
  assert.equal((await settle()).questions[0]?.answered, true);
});

test("a question with one obvious answer, such as trying a step again, gets no options", async () => {
  const { advised, start } = setup({
    models: { plans: [plan("Add stops")] },
    config: { maxGoals: 0 },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  assert.equal(app.questions[0]?.kind, "goals");
  assert.equal(app.questions[0]?.advice, undefined);
  assert.equal(advised.length, 0);
});

test("a question saved before options were laid out gets them after a restart", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { deps, advised, start } = setup({
    file,
    models: { plans: [currencyPlan], advice: ["", "", JSON.stringify(ADVICE)] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  await start();
  const saved = JSON.parse(readFileSync(file, "utf8")) as { apps: App[] };
  delete saved.apps[0]!.questions[0]!.advice;
  writeFileSync(file, JSON.stringify(saved));
  const restarted = new Orchestrator(deps);
  restarted.start();
  await restarted.idle();
  restarted.stop();
  assert.equal(advised.length, 3);
  assert.equal(restarted.view().apps[0]?.questions[0]?.advice?.decision, ADVICE.decision);
});

test("answering a question the app isn't waiting on leaves its back-off alone", async () => {
  const { orchestrator, settle, start } = setup({
    models: {
      plans: [JSON.stringify({ title: "Add stops", goal: "G.", questions: ["Which currency?"] })],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
    git: { failures: [{ pattern: /^gh issue view/, times: 9 }] },
  });
  let app = await start();
  assert.equal(app.step, "build");
  assert.equal(app.goals[0]?.failures, 1);
  const retryAt = app.goals[0]?.retryAt;
  const question = app.questions.find((entry) => !entry.blocking);
  orchestrator.answer(app.id, question?.id, "Euros.");
  app = await settle();
  assert.ok(retryAt);
  assert.equal(app.goals[0]?.retryAt, retryAt);
  assert.equal(app.goals[0]?.failures, 1);
});

test("an answer given after an app is done goes into its charter, and the app is checked again", async () => {
  const { orchestrator, git, asked, settle, start } = setup({
    models: {
      plans: [JSON.stringify({ title: "Add stops", goal: "G.", questions: ["Which currency?"] })],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const done = await start();
  assert.equal(done.step, "done");
  assert.equal(asked.filter((entry) => entry.kind === "judge").length, 1);
  orchestrator.answer(done.id, done.questions[0]?.id, "Euros.");
  const app = await settle();
  assert.equal(app.step, "done");
  assert.deepEqual(app.decisions, []);
  assert.equal(asked.filter((entry) => entry.kind === "judge").length, 2, "checked again");
  assert.match(asked.at(-1)?.text ?? "", /Euros\./, "against the charter with your answer");
  assert.match(git.charter() ?? "", /- \*\*Which currency\?\*\* Euros\.\n$/);
});

test("an app can be removed once it has stopped, keeping its folder", async () => {
  const { orchestrator, start } = setup({ models: { plans: [plan("Add stops")] } });
  const app = await start();
  assert.throws(
    () => orchestrator.remove("nope"),
    (error: AppError) => error.status === 404,
  );
  orchestrator.remove(app.id);
  assert.deepEqual(orchestrator.view().apps, []);
  assert.equal(existsSync(app.folder), true);
});

test("the planner's, rewriter's and judge's replies are read strictly", () => {
  assert.deepEqual(
    parsePlan('```json\n{"title": " Add  stops ", "goal": "G", "questions": []}\n```'),
    {
      goals: [{ title: "Add stops", text: "G" }],
      questions: [],
    },
  );
  assert.deepEqual(
    parsePlan(
      '{"goals": [{"title": "A", "goal": "a"}, {"title": "No goal"}, null, {"title": "B", "goal": "b"}]}',
    ),
    {
      goals: [
        { title: "A", text: "a" },
        { title: "B", text: "b" },
      ],
      questions: [],
    },
  );
  assert.deepEqual(parsePlan('{"goals": []}'), { goals: [], questions: [] });
  assert.equal(parsePlan('{"goals": [{"title": "T"}]}'), null);
  assert.deepEqual(parsePlan('{"questions": ["Web?", "", 3]}'), {
    goals: [],
    questions: ["Web?"],
  });
  assert.equal(parsePlan('{"title": "T"}'), null, "a title with no goal is no plan");
  assert.equal(parsePlan("no json"), null);
  assert.deepEqual(
    parsePlan(
      '{"goals": [{"title": "A", "goal": "a", "size": " Small "}, {"title": "B", "goal": "b", "size": "huge"}]}',
    ),
    {
      goals: [
        { title: "A", text: "a", size: "small" },
        { title: "B", text: "b" },
      ],
      questions: [],
    },
    "a size it doesn't know is left out",
  );

  // A goal's files: paths of the repo, new ones marked, cut to eight.
  const filesOf = (goal: PlanGoal | undefined) =>
    goal && "files" in goal ? goal.files : undefined;
  const [planned] =
    parsePlan(
      JSON.stringify({
        goals: [
          {
            title: "T",
            goal: "G",
            files: [
              { path: " ./src\\app.ts " },
              { path: "src/stops.ts", new: true },
              "README.md",
              { path: "src/app.ts" },
              { path: "/etc/passwd" },
              { path: "C:/Users/me/app.ts" },
              { path: "../outside.ts" },
              { path: "src/../../outside.ts" },
              { path: "a`b.ts" },
              { path: "" },
              { new: true },
              7,
              ...["1", "2", "3", "4", "5", "6"].map((name) => `src/${name}.ts`),
            ],
          },
        ],
      }),
    )?.goals ?? [];
  assert.deepEqual(filesOf(planned), [
    { path: "src/app.ts", new: false },
    { path: "src/stops.ts", new: true },
    { path: "README.md", new: false },
    ...["1", "2", "3", "4", "5"].map((name) => ({ path: `src/${name}.ts`, new: false })),
  ]);
  assert.equal(
    filesOf(parsePlan('{"goals": [{"title": "T", "goal": "G", "files": "src/a.ts"}]}')?.goals[0]),
    undefined,
    "files that aren't a list are none",
  );

  assert.deepEqual(parseRewrite('{"goal": " G "}'), { goal: "G" });
  assert.deepEqual(parseRewrite('{"goal": "G", "size": " Small "}'), { goal: "G", size: "small" });
  for (const size of ['"huge"', "3", "null"]) {
    assert.deepEqual(parseRewrite(`{"goal": "G", "size": ${size}}`), { goal: "G" }, size);
  }
  assert.deepEqual(parseRewrite('Here: {"question": "Q?"}'), { question: "Q?" });
  assert.equal(parseRewrite("{}"), null);

  assert.deepEqual(parseAppVerdict("VERDICT: NOT DONE\n- x"), { done: false, findings: "- x" });
  assert.deepEqual(parseAppVerdict("**VERDICT: DONE**"), { done: true, findings: "" });
  assert.equal(parseAppVerdict("Looks good.\nVERDICT: DONE"), null);

  assert.equal(charterQuestion("CHARTER QUESTION: Web?"), "Web?");
  assert.equal(charterQuestion("Set up.\n\nCHARTER QUESTION: Web?"), null);

  assert.deepEqual(jsonIn('Sure.\n```\n{"a": 1}\n```\nDone.'), { a: 1 });
  assert.equal(jsonIn("[1, 2]"), null);
});

/** Where a schema breaks a rule the providers' strict schemas share, as paths into it. */
function notStrict(schema: Schema, at = "reply"): string[] {
  const wrong: string[] = [];
  if (schema.type === "object") {
    const properties = schema.properties as Record<string, Schema>;
    const required = schema.required as string[];
    if (schema.additionalProperties !== false) wrong.push(`${at}: allows other properties`);
    for (const [key, value] of Object.entries(properties)) {
      if (!required.includes(key)) wrong.push(`${at}.${key}: not required`);
      wrong.push(...notStrict(value, `${at}.${key}`));
    }
  }
  if (schema.anyOf && (schema.type || schema.properties)) wrong.push(`${at}: a union with a type`);
  for (const option of (schema.anyOf as Schema[] | undefined) ?? []) {
    wrong.push(...notStrict(option, `${at}|`));
  }
  if (schema.items) wrong.push(...notStrict(schema.items as Schema, `${at}[]`));
  const taken = ["type", "properties", "required", "additionalProperties"];
  taken.push("anyOf", "items", "enum", "description");
  const other = Object.keys(schema).filter((key) => !taken.includes(key));
  return other.length ? [...wrong, `${at}: ${other.join(", ")} isn't taken by all`] : wrong;
}

test("the plan's, rewrite's and advice's schemas keep to what every provider takes", () => {
  for (const schema of [
    planSchema({ ahead: 0, queued: 0 }),
    planSchema({ ahead: 3, queued: 0 }),
    planSchema({ ahead: 3, queued: 2 }),
    REWRITE_SCHEMA,
    CHARTER_ADVICE_SCHEMA,
    HANDBACK_ADVICE_SCHEMA,
  ]) {
    assert.equal(schema.type, "object", "none has a union at the top");
    assert.deepEqual(notStrict(schema), []);
  }
  // A plan that may not queue goals isn't offered a queue, or goals to keep from one.
  assert.deepEqual(planSchema({ ahead: 0, queued: 2 }), planSchema({ ahead: 0, queued: 0 }));
});

test("a rewrite's schema offers the sizes a plan's does, or null", () => {
  const within = (schema: Schema, key: string) =>
    (schema.properties as Record<string, Schema>)[key] as Schema;
  const goals = within(planSchema({ ahead: 0, queued: 0 }), "goals");
  const planned = within(goals.items as Schema, "size");
  assert.deepEqual(planned.enum, ["small", "medium", "large"]);
  assert.deepEqual(within(REWRITE_SCHEMA, "size")?.anyOf, [planned, { type: "null" }]);
});

test("replies that fit the schemas, with null for what isn't given, are read as before", () => {
  const files = [{ path: "src/stops.ts", new: true }];
  assert.deepEqual(
    parsePlan(
      JSON.stringify({
        goals: [
          { title: "Add stops", goal: "G", size: "small", files },
          { queued: 1, needs: null },
        ],
        queue: [
          { title: "Add costs", goal: "C", size: "large", files: [], needs: ["1", "#12"] },
          { queued: 2, needs: [] },
        ],
        questions: [],
      }),
    ),
    {
      goals: [{ title: "Add stops", text: "G", size: "small", files }, { queued: 1 }],
      queue: [
        { title: "Add costs", text: "C", size: "large", needs: [{ goal: 1 }, { issue: 12 }] },
        { queued: 2, needs: [] },
      ],
      questions: [],
    },
    "null needs leave a kept goal's as they are",
  );
  assert.deepEqual(parseRewrite('{"goal": "G", "question": null}'), { goal: "G" });
  assert.deepEqual(parseRewrite('{"goal": null, "question": "Q?"}'), { question: "Q?" });
  assert.deepEqual(parseRewrite('{"goal": "G", "size": "large", "question": null}'), {
    goal: "G",
    size: "large",
  });
  assert.deepEqual(
    parseRewrite('{"goal": "G", "size": null, "question": null}'),
    { goal: "G" },
    "a null size is none",
  );
  assert.equal(parseRewrite('{"goal": null, "size": null, "question": null}'), null);
  assert.equal(parseRewrite('{"goal": null, "question": null}'), null);
});

test("a goal's files keep only paths on the base branch and new files a build may add", () => {
  const tree = "README.md\0src/app.ts\0acceptance/stops.test.ts\0";
  assert.deepEqual(
    startFiles(
      [
        { path: "src/app.ts", new: false },
        { path: "src/gone.ts", new: false },
        { path: "src/stops.ts", new: true },
        { path: "README.md", new: true },
        { path: "acceptance/stops.test.ts", new: false },
        { path: "acceptance/costs.test.ts", new: true },
        { path: ".switchboard/extra.json", new: true },
      ],
      tree,
    ),
    [
      { path: "src/app.ts", new: false },
      { path: "src/stops.ts", new: true },
      // Marked new, but already there: it's read or changed like any other.
      { path: "README.md", new: false },
      // Locked tests may be read, but no build may add one.
      { path: "acceptance/stops.test.ts", new: false },
    ],
  );
  assert.deepEqual(startFiles([{ path: "src/app.ts", new: false }], ""), []);
});

test("the planner names the files each goal starts from, and the issue lists the ones that exist", async () => {
  const { orchestrator, deps, asked, git, settle } = setup({
    atOnce: 2,
    git: { files: "CHARTER.md\0package.json\0src/app.ts\0" },
    models: {
      plans: [
        JSON.stringify({
          goals: [
            {
              title: "Add stops",
              goal: "Stops exist.",
              files: [
                { path: "src/app.ts" },
                { path: "src/stops.ts", new: true },
                { path: "src/missing.ts" },
              ],
            },
            { title: "Add costs", goal: "Costs exist." },
          ],
        }),
        plans(),
      ],
    },
    checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b")] },
  });
  const { going, end } = heldBuilds(deps);
  await orchestrator.create({ name: "Trip planner", charter: CHARTER });
  await until(() => going().length === 2, "both goals are built");

  const planned = () => asked.filter((entry) => entry.kind === "plan").map((entry) => entry.text);
  assert.match(planned()[0] ?? "", /"files": \[\{"path": "\.\.\."\}/);
  assert.match(planned()[0] ?? "", /give each goal's "files" and keep the lists apart/);

  const stops = git.issues.get(1)?.body ?? "";
  assert.match(
    stops,
    /## Goal\n\nStops exist\.\n\n## Start here\n\n.*starting point.*other files may need changing too.*\n\n- `src\/app\.ts`\n- `src\/stops\.ts` \(new\)\n$/,
  );
  assert.doesNotMatch(stops, /missing/);
  assert.doesNotMatch(git.issues.get(2)?.body ?? "", /Start here/, "no files, no section");

  // The next plan sees which files the goal still in progress starts from.
  end(2);
  await until(() => planned().length === 2, "the next plan");
  assert.match(
    planned()[1] ?? "",
    /- #1 Add stops \(in progress\), starting from `src\/app\.ts`, `src\/stops\.ts` \(new\)\n- #2 Add costs \(merged\)\n/,
  );
  end(1);
  assert.equal((await settle()).step, "done");
});

test("files with non-ASCII names keep them in the planner's list, the issue and the app check", async () => {
  const { deps, git, asked, start } = setup({
    models: {
      plans: [
        JSON.stringify({
          title: "Add stops",
          goal: "Stops exist.",
          files: ["src/café.ts", "src/日本語 🎉.ts", "src/größe.ts"],
        }),
      ],
    },
    checks: { [ACCEPTANCE]: failing("1 failing: add a stop") },
  });
  const files = ["src/app.ts", "src/café.ts", "src/日本語 🎉.ts"];
  deps.exec = withRealFiles(git.exec, files, /^ls-/);
  const app = await start();
  assert.equal(app.step, "done", app.note);

  for (const kind of ["plan", "judge"]) {
    const text = asked.find((entry) => entry.kind === kind)?.text ?? "";
    assert.ok(text.includes(`The files in the repo:\n\n${files.join("\n")}`), text);
  }
  // The one that isn't in the repo is still left out.
  assert.match(
    git.issues.get(1)?.body ?? "",
    /## Start here\n\n.*\n\n- `src\/café\.ts`\n- `src\/日本語 🎉\.ts`\n$/,
  );
});

test("a line break in a file's name can't add a line to the files models see", () => {
  const files = "src/a\nb.ts\0src/c.ts\0";
  const text = appCheckPrompt({ charter: CHARTER, goals: [], output: "", files });
  assert.ok(text.endsWith("The files in the repo:\n\nsrc/a%0Ab.ts\nsrc/c.ts"), text);
});

const ADVICE = {
  decision: "Which currency trip costs are shown in",
  options: [
    { label: "Euros", detail: "Every cost in EUR, which the charter's trips through France use." },
    { label: "Each stop's own", detail: "Show each cost in the currency it was paid in." },
  ],
  recommended: 0,
  why: "The charter's trips are all in France.",
};

test("a model's options for a question are read strictly", () => {
  assert.deepEqual(parseAdvice("```json\n" + JSON.stringify(ADVICE) + "\n```"), ADVICE);
  const spaced = {
    ...ADVICE,
    decision: "  Which\n currency  ",
    options: [{ label: " Euros ", detail: " EUR " }, ADVICE.options[1]],
  };
  assert.deepEqual(parseAdvice(JSON.stringify(spaced)), {
    ...ADVICE,
    decision: "Which currency",
    options: [{ label: "Euros", detail: "EUR" }, ADVICE.options[1]],
  });
  const one = { ...ADVICE, options: ADVICE.options.slice(0, 1) };
  assert.equal(parseAdvice(JSON.stringify(one)), null, "one option is no choice");
  const five = { ...ADVICE, options: [...ADVICE.options, ...ADVICE.options, ADVICE.options[0]] };
  assert.equal(parseAdvice(JSON.stringify(five))?.options.length, 4, "at most four are kept");
  const past = { ...ADVICE, recommended: 2 };
  assert.equal(parseAdvice(JSON.stringify(past)), null, "it recommends one of its options");
  assert.equal(parseAdvice(JSON.stringify({ ...ADVICE, recommended: "0" })), null);
  assert.equal(parseAdvice(JSON.stringify({ ...ADVICE, decision: " " })), null);
  assert.equal(parseAdvice(JSON.stringify({ ...ADVICE, why: "" })), null);
  const blank = {
    ...ADVICE,
    options: [{ label: "", detail: "x" }, ...ADVICE.options],
    recommended: 1,
  };
  assert.equal(parseAdvice(JSON.stringify(blank))?.options.length, 2, "a blank label is dropped");
  assert.equal(parseAdvice("no json"), null);
  const long = { ...ADVICE, decision: "d".repeat(500) };
  assert.ok((parseAdvice(JSON.stringify(long))?.decision.length ?? 0) <= 200);
});

test("the model that lays out your options reads the charter, the question and the goal", () => {
  const text = advicePrompt({
    name: "Trip planner",
    charter: CHARTER,
    question: "How should #1 Add stops go on?",
    goal: { issue: 1, title: "Add stops", handback: "The goal asks for maps and no network." },
  });
  assert.match(text, /^Help the author of Trip planner/);
  assert.match(text, /A trip planner for two\./);
  assert.match(text, /How should #1 Add stops go on\?/);
  assert.match(text, /#1 Add stops/);
  assert.match(text, /The goal asks for maps and no network\./);
  assert.match(text, /"recommended"/);
  assert.doesNotMatch(advicePrompt({ name: "A", charter: CHARTER, question: "Q?" }), /Why its/);
});

test("your answers are added to the charter under one Decisions heading", () => {
  const once = withDecisions("# App\n\nText.\n", [{ question: "Web?", answer: "Yes.\nWeb." }]);
  assert.equal(once, "# App\n\nText.\n\n## Decisions\n\n- **Web?** Yes. Web.\n");
  const twice = withDecisions(once, [{ question: "Dark?", answer: "No." }]);
  assert.equal(twice.match(/## Decisions/g)?.length, 1);
  assert.match(twice, /- \*\*Web\?\*\* Yes\. Web\.\n- \*\*Dark\?\*\* No\.\n$/);
  // A section after Decisions stays after it, and the answer goes in Decisions, not under it.
  const middle = "# App\n\n## Decisions\n\n- **Web?** Yes.\n\n## Non-goals\n- Ads.\n";
  assert.equal(
    withDecisions(middle, [{ question: "Dark?", answer: "No." }]),
    "# App\n\n## Decisions\n\n- **Web?** Yes.\n- **Dark?** No.\n\n## Non-goals\n- Ads.\n",
  );
  // An empty Decisions section gets the answer under its heading; a smaller heading inside it is part of it.
  assert.equal(
    withDecisions("## Decisions\n### Early\n- a\n## Next\n", [{ question: "Q?", answer: "A." }]),
    "## Decisions\n### Early\n- a\n- **Q?** A.\n\n## Next\n",
  );
  assert.equal(
    withDecisions("## Decisions\n\n## Next\n", [{ question: "Q?", answer: "A." }]),
    "## Decisions\n\n- **Q?** A.\n\n## Next\n",
  );
  // A one-line snippet in triple backticks doesn't hide the Decisions heading after it.
  assert.equal(
    withDecisions("```npm test```\n\n## Decisions\n- a\n", [{ question: "Q?", answer: "A." }]),
    "```npm test```\n\n## Decisions\n- a\n- **Q?** A.\n",
  );
  // A heading inside a code fence in Decisions is part of the section, not its end.
  const fenced = "## Decisions\n- **Web?** Yes.\n```md\n## Summary\n```\n\n## Next\n";
  assert.equal(
    withDecisions(fenced, [{ question: "Q?", answer: "A." }]),
    "## Decisions\n- **Web?** Yes.\n```md\n## Summary\n```\n- **Q?** A.\n\n## Next\n",
  );
});

test("the app file must name the checks and the acceptance command", () => {
  const folder = tempDir("app-file-");
  assert.equal(readAppFile(folder), "is missing");
  mkdirSync(path.join(folder, ".switchboard"));
  const write = (text: string) =>
    writeFileSync(path.join(folder, ".switchboard", "app.json"), text);
  write("{");
  assert.equal(readAppFile(folder), "isn't valid JSON");
  write('{"checks": "npm test", "acceptance": "x"}');
  assert.match(readAppFile(folder) as string, /needs "checks"/);
  write('{"checks": [], "acceptance": ""}');
  assert.match(readAppFile(folder) as string, /needs "acceptance"/);
  // A package script could be changed by a build, so the command must name the locked folder.
  write('{"checks": ["npm test"], "acceptance": "npm run acceptance"}');
  assert.match(readAppFile(folder) as string, /to name the acceptance\/ folder itself/);
  write('{"checks": ["npm test"], "acceptance": "npx playwright test acceptance/"}');
  assert.deepEqual(readAppFile(folder), {
    checks: ["npm test"],
    acceptance: "npx playwright test acceptance/",
  });
});

test("an epic in a repo you have is set up by a merged pull request, then built like any app", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { orchestrator, deps, git, asked, built, checked, sessions, yours, startInYours } = setup({
    file,
    models: { plans: [plan("Share a trip")] },
    checks: { [ACCEPTANCE]: failing("1 failing: share a trip") },
  });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  assert.equal(app.folder, yours);
  assert.equal(app.repo, "me/trip-planner");
  assert.equal(git.ran(/^gh repo create/).length, 0);

  // It's all on a branch of its own, made from main. Nothing goes to main but what you merge.
  assert.equal(app.base, "autopilot-develop");
  assert.deepEqual(git.ran(/^git push/)[0]?.args, [
    "push",
    "origin",
    "refs/remotes/origin/main:refs/heads/autopilot-develop",
  ]);
  assert.equal(git.ran(/^git push .*:refs\/heads\/main$/).length, 0);
  const scratch = git.ran(/^git worktree add --detach/).map(({ args }) => args.at(-1));
  assert.ok(scratch.length > 2);
  assert.ok(scratch.every((from) => from === "origin/autopilot-develop"));

  // The charter went to it from a throwaway checkout, and the dashboard didn't keep it.
  assert.equal(git.charter(), `# Trip sharing\n\n${CHARTER}\n`);
  assert.ok(git.ran(/^git commit -m Add the charter for Trip sharing$/).length);
  assert.equal(orchestrator.view().apps[0]?.charterWaiting, false);
  assert.doesNotMatch(readFileSync(file, "utf8"), /A trip planner for two/);

  // The agent worked in a throwaway checkout, listed under your repo, and nothing ran in yours.
  const [session] = sessions.list();
  assert.ok(session?.folder?.startsWith(path.join(deps.worktrees, "trip-sharing-setup-")));
  assert.equal(session?.group, yours);
  assert.match(session?.held ?? "", /setup of Trip sharing is over/);
  assert.match(asked[0]?.text ?? "", /already holds a working app/);
  assert.deepEqual(readdirSync(yours), [".git"]);
  const changing = /^git (commit|add|merge(?!-base)|checkout|switch|reset|push)\b/;
  // But the push that makes the branch, which touches no files.
  const inYours = git.ran(changing).filter((call) => call.cwd === yours);
  assert.deepEqual(
    inYours.map(({ args }) => args.at(-1)),
    ["refs/remotes/origin/main:refs/heads/autopilot-develop"],
  );
  assert.deepEqual(readdirSync(deps.worktrees), []);

  // Its checks passed first, then the pull request merged at the commit they passed on.
  assert.deepEqual(checked.slice(0, 2), APP_FILE.checks);
  assert.equal(
    git.ran(/^git push --force origin HEAD:refs\/heads\/switchboard\/trip-sharing-setup$/).length,
    1,
  );
  const [created] = git.ran(/^gh pr create/);
  assert.match(
    created?.args.join(" ") ?? "",
    /--base autopilot-develop --head switchboard\/trip-sharing-setup/,
  );
  assert.match(created?.input ?? "", /- `npm test`/);
  assert.deepEqual(git.ran(/^gh pr merge/)[0]?.args.slice(2), [
    "https://github.com/me/trip-planner/pull/7",
    "--squash",
    "--match-head-commit",
    "c0ffee",
  ]);

  // From there it goes as for any app, with the planner told the app was there before.
  const planned = asked.find((entry) => entry.kind === "plan")?.text ?? "";
  assert.match(planned, /already held a working app before this charter/);
  assert.match(planned, /1 failing: share a trip/);
  assert.deepEqual(built, [
    {
      repo: {
        folder: yours,
        checks: APP_FILE.checks,
        locked: [LOCKED, ".switchboard/"],
        autoMerge: true,
        base: "autopilot-develop",
      },
      issue: 1,
    },
  ]);

  // It ends with one pull request into main, which is left for you to merge.
  const final = "https://github.com/me/trip-planner/pull/8";
  assert.equal(app.finalPr, final);
  const opened = git.ran(/^gh pr create/);
  assert.equal(opened.length, 2);
  assert.match(
    opened[1]?.args.join(" ") ?? "",
    /--base main --head autopilot-develop --title Trip sharing/,
  );
  assert.match(opened[1]?.input ?? "", /Merging this into `main` is up to you/);
  assert.match(opened[1]?.input ?? "", /^- Closes #1: Share a trip$/m);
  assert.ok(git.ran(/^gh pr merge/).every(({ args }) => args[2] !== final));
  assert.match(
    app.note,
    /It's on autopilot-develop, and its pull request into main is yours to merge\.$/,
  );
});

test("a new app has no branch of its own and no final pull request", async () => {
  const { git, start } = setup();
  const app = await start();
  assert.equal(app.step, "done");
  assert.equal(app.base, "main");
  assert.equal(app.finalPr ?? null, null);
  assert.equal(git.ran(/autopilot-develop|^gh pr/).length, 0);
});

test("a branch an earlier app left is kept, and the next one gets a name of its own", async () => {
  const heads = "main ba5e\nautopilot-develop 01d\nautopilot-develop-2 01d2\n";
  const taken = setup({ git: { heads } });
  assert.equal((await taken.startInYours()).base, "autopilot-develop-3");
  // One with nothing on it yet was made just before a restart.
  const same = setup({ git: { heads: "main ba5e\nautopilot-develop ba5e\n" } });
  assert.equal((await same.startInYours()).base, "autopilot-develop");
});

test("an app started on your main branch moves to one of its own before it builds any more", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { deps, git, built, startInYours } = setup({
    file,
    models: { plans: [plan("Share a trip")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    builds: [null],
  });
  await startInYours();
  const saved = JSON.parse(readFileSync(file, "utf8")) as { apps: App[] };
  Object.assign(saved.apps[0] as App, { base: "main", mergeInto: undefined });
  Object.assign(saved.apps[0]?.goals[0] as object, { retryAt: 0 });
  writeFileSync(file, JSON.stringify(saved));
  built.length = 0;
  const before = git.calls.length;
  const restarted = new Orchestrator(deps);
  restarted.wake();
  await restarted.idle();
  const [app] = restarted.view().apps;
  assert.equal(app?.step, "done");
  assert.equal(app?.base, "autopilot-develop");
  assert.deepEqual(
    built.map(({ repo }) => repo.base),
    ["autopilot-develop"],
  );
  assert.equal(app?.finalPr, "https://github.com/me/trip-planner/pull/8");
  const pushed = git.calls.slice(before).filter(({ args }) => args[0] === "push");
  assert.match(pushed[0]?.args.join(" ") ?? "", /origin\/main:refs\/heads\/autopilot-develop$/);
});

test("a setup opened into your main branch is pointed at the app's own before it merges", async () => {
  const { git, startInYours } = setup({ git: { setupInto: "main" } });
  assert.equal((await startInYours()).step, "done");
  const order = git
    .ran(/^gh pr (edit|merge)/)
    .map(({ args }) => [args[1], args[3], args[4]].join(" "));
  assert.equal(order[0], "edit --base autopilot-develop");
  assert.match(order[1] ?? "", /^merge/);
});

test("a goal you merged into the app's branch yourself counts, though its issue is still open", async () => {
  const { built, startInYours } = setup({
    models: { plans: [plan("Share a trip")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    git: { mergedHeads: ["switchboard/trip-sharing-setup", "switchboard/1-share-a-trip-2"] },
  });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  assert.equal(app.goals[0]?.state, "merged");
  assert.equal(built.length, 0);

  const other = setup({
    models: { plans: [plan("Share a trip")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    git: { mergedHeads: ["switchboard/trip-sharing-setup", "switchboard/12-something"] },
  });
  await other.startInYours();
  assert.equal(other.built.length, 1);
});

test("a finished app you go on with updates its pull request, or starts from main once you merged it", async () => {
  for (const finalState of ["OPEN", "MERGED", "CLOSED"]) {
    const { orchestrator, git, startInYours, settle } = setup({ git: { finalState } });
    assert.equal((await startInYours()).step, "done");
    const { charter } = await orchestrator.charter("trip-sharing");
    await orchestrator.editCharter("trip-sharing", { charter: EDITED, was: charter });
    const app = await settle();
    assert.equal(app.step, "done", app.note);
    assert.equal(app.base, "autopilot-develop");
    const started = git.ran(/^git push origin refs\/remotes\/origin\/main:/).length;
    assert.equal(started, finalState === "MERGED" ? 2 : 1, finalState);
    const opened = git.ran(/^gh pr create .*--head autopilot-develop/).length;
    assert.equal(opened, finalState === "OPEN" ? 1 : 2, finalState);
    const edited = git.ran(/^gh pr edit \S+\/pull\/8 --body-file -$/).length;
    assert.equal(edited, finalState === "OPEN" ? 1 : 0, finalState);
  }
});

test("a finished app's charter can still be read once merging its branch has deleted it", async () => {
  const { orchestrator, deps, git, startInYours } = setup();
  assert.equal((await startInYours()).step, "done");
  deps.exec = async (file, args, options) => {
    if (args.join(" ") === "show origin/autopilot-develop:CHARTER.md") {
      throw new ExecError("git show failed: invalid object name", "");
    }
    return git.exec(file, args, options);
  };
  assert.equal((await orchestrator.charter("trip-sharing")).charter, git.charter());
});

test("an app clears only its own leftover checkouts, not those of an app whose id starts the same", async () => {
  const at = clock.now.toString(36);
  const jobs = ["charter", "setup", "check"];
  const leftBy = (id: string) => jobs.map((job) => `${id}-${job}-${at}`);
  const others = [
    // Apps whose ids are this one's and more, or end in it.
    ...["-check", "-setup", "-charter", "-2"].flatMap((more) => leftBy(`trip-sharing${more}`)),
    ...leftBy("my-trip-sharing"),
    // Autopilot's builds, in repos named like this app and a job.
    ...jobs.flatMap((job) => [`trip-sharing-${job}-12-${at}`, `trip-sharing-${job}-12-${at}-2`]),
    // Not named by the dashboard at all.
    "trip-sharing-check-backup",
    "trip-sharing-setup-",
  ];
  const { deps, git, startInYours } = setup({ models: { plans: [plan("Share a trip")] } });
  for (const folder of [...others, ...leftBy("trip-sharing")]) {
    mkdirSync(path.join(deps.worktrees, folder), { recursive: true });
    writeFileSync(path.join(deps.worktrees, folder, "work.txt"), "not committed");
  }
  clock.now += 1000;
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  const made = git.ran(/^git worktree add --detach/).map(({ args }) => args.at(-2) ?? "");
  for (const job of jobs) {
    assert.ok(made.some((tree) => path.basename(tree).startsWith(`trip-sharing-${job}-`)));
  }
  // Its own are gone, and everyone else's are as they were.
  assert.deepEqual(readdirSync(deps.worktrees).sort(), others.sort());
  for (const folder of others) assert.ok(existsSync(path.join(deps.worktrees, folder, "work.txt")));
});

test("an app whose id ends in a job's name clears its own leftover checkouts", async () => {
  const at = clock.now.toString(36);
  const { deps, start } = setup();
  const other = `trip-check-${at}`;
  for (const folder of [other, `trip-check-check-${at}`]) {
    mkdirSync(path.join(deps.worktrees, folder), { recursive: true });
  }
  clock.now += 1000;
  const app = await start("Trip check");
  assert.equal(app.id, "trip-check");
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(readdirSync(deps.worktrees), [other]);
});

test("the planner isn't told a new app was there before", async () => {
  const { asked, start } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  await start();
  const planned = asked.find((entry) => entry.kind === "plan")?.text ?? "";
  assert.doesNotMatch(planned, /already held/);
});

test("a setup of your repo whose checks fail goes back to the agent with their output, once", async () => {
  const { git, startInYours } = setup({ checks: { "npm test": failing("2 tests broke") } });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  assert.equal(git.ran(/^gh pr merge/).length, 1);

  const failed = setup({
    checks: { "npm test": [...failing("2 tests broke"), ...failing("still broken")] },
  });
  const stuck = await failed.startInYours();
  assert.equal(stuck.step, "scaffold");
  assert.equal(stuck.failures, 1);
  // The note says which check, without what it printed.
  assert.match(
    stuck.note,
    /^The setup step failed: `npm test` failed with exit code 1\. Trying again in 2 minutes\.$/,
  );
  assert.equal(failed.git.ran(/^gh pr/).length, 0);
  assert.deepEqual(readdirSync(failed.deps.worktrees), []);
  const told = failed.sessions
    .get(failed.sessions.list()[0]!.id)
    .messages.filter((entry) => entry.role === "user");
  assert.match(told[1]?.content ?? "", /^`npm test` failed with exit code 1\. Fix it and commit/);
  assert.match(told[1]?.content ?? "", /2 tests broke/);
});

test("a setup's pull request that doesn't merge is tried again without setting up again", async () => {
  const { git, asked, reviewed, startInYours, retry } = setup({
    git: { failures: [{ pattern: /^gh pr merge/, times: 1, output: "not mergeable" }] },
  });
  let app = await startInYours();
  assert.equal(app.step, "scaffold");
  assert.match(
    app.note,
    /couldn't merge https:\/\/github\.com\/me\/trip-planner\/pull\/7: .*not mergeable/,
  );
  app = await retry();
  assert.equal(app.step, "done", app.note);
  assert.equal(asked.filter((entry) => entry.kind === "setup").length, 1);
  // Copilot reviewed it before the first try to merge, and isn't asked again.
  assert.equal(reviewed.length, 1);
  assert.equal(git.ran(/^gh pr create .*--base autopilot-develop/).length, 1);
});

test("before a setup's pull request merges, Copilot is asked to review the commit its checks passed on", async () => {
  const { deps, git, asked, reviewed, startInYours } = setup();
  let mergedBefore = -1;
  const review = deps.autopilot.reviewByCopilot;
  deps.autopilot.reviewByCopilot = async (pr, cwd) => {
    mergedBefore = git.ran(/^gh pr merge/).length;
    return review(pr, cwd);
  };
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(reviewed, [
    {
      repo: "me/trip-planner",
      base: "autopilot-develop",
      url: "https://github.com/me/trip-planner/pull/7",
      sha: "c0ffee",
    },
  ]);
  assert.equal(mergedBefore, 0);
  // With no comments, what was checked merges, and the agent isn't asked again.
  assert.equal(asked.filter((entry) => entry.kind === "copilot-fix").length, 0);
  assert.equal(git.ran(/^gh pr merge .*--match-head-commit c0ffee$/).length, 1);
});

test("with Copilot's credits used up, or no review in time, the setup merges as it did", async () => {
  for (const note of [
    "Copilot wasn't asked to review it, since your Copilot credits are used up and extra spending is off.",
    "Copilot didn't review it within 15 minutes.",
  ]) {
    const { git, asked, startInYours } = setup({ copilot: { comments: [], note } });
    const app = await startInYours();
    assert.equal(app.step, "done", app.note);
    assert.equal(asked.filter((entry) => entry.kind === "copilot-fix").length, 0);
    assert.equal(git.ran(/^gh pr merge .*--match-head-commit c0ffee$/).length, 1);
    assert.equal(git.ran(/^git push origin .*-setup$/).length, 0);
  }
});

/** Copilot's review of the setup, with a comment on a locked test and one on the app file. */
const SETUP_REVIEW = {
  comments: [
    { path: "acceptance/stops.test.js", line: 3, body: "This test passes before any stop exists." },
    { path: ".switchboard/app.json", line: null, body: "Lint isn't among the checks." },
  ],
  note: "Copilot left 2 comments on it, which the agent worked through.",
};

test("Copilot's comments on a setup go to its agent, and the fix is checked and pushed before it merges", async () => {
  const { git, asked, checked, reviewed, sessions, startInYours } = setup({
    copilot: SETUP_REVIEW,
    // The commit the first setup's checks pass on, then the one the fix's do.
    git: { headRevs: ["c0ffee", "c0ffee", "c0ffee", "f1x3d", "f1x3d", "f1x3d"] },
  });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);

  // The agent that set it up worked on them, in the same session.
  assert.deepEqual(
    asked.slice(0, 2).map((entry) => entry.kind),
    ["setup", "copilot-fix"],
  );
  assert.equal(sessions.list().length, 1);
  const told = sessions
    .get(sessions.list()[0]!.id)
    .messages.filter((entry) => entry.role === "user");
  const fix = told[1]?.content ?? "";
  assert.match(fix, /^GitHub Copilot reviewed the pull request and left these 2 comments\./);
  assert.ok(
    fix.includes(
      "Comment 1, on `acceptance/stops.test.js` line 3:\n\nThis test passes before any stop exists.",
    ),
  );
  assert.ok(fix.includes("Comment 2, on `.switchboard/app.json`:\n\nLint isn't among the checks."));
  assert.match(sessions.list()[0]?.held ?? "", /setup of Trip sharing is over/);

  // The fix passed the checks like the first setup, then went to the pull request and merged.
  assert.deepEqual(checked.slice(0, 4), [...APP_FILE.checks, ...APP_FILE.checks]);
  assert.equal(
    git.ran(/^git push origin f1x3d:refs\/heads\/switchboard\/trip-sharing-setup$/).length,
    1,
  );
  const [edited] = git.ran(
    /^gh pr edit https:\/\/github\.com\/me\/trip-planner\/pull\/7 --body-file -$/,
  );
  assert.match(edited?.input ?? "", /- `npm test`/);
  assert.deepEqual(git.ran(/^gh pr merge/)[0]?.args.slice(2), [
    "https://github.com/me/trip-planner/pull/7",
    "--squash",
    "--match-head-commit",
    "f1x3d",
  ]);
  // Copilot was asked once: its review of the fix isn't waited for.
  assert.equal(reviewed.length, 1);
});

test("a Copilot fix of a setup that fails its checks leaves the setup to merge as first checked", async () => {
  const { git, asked, sessions, startInYours } = setup({
    copilot: SETUP_REVIEW,
    checks: {
      "npm test": [
        { ok: true, code: 0, output: "passed" },
        ...failing("the fix broke a test"),
        ...failing("still broken"),
      ],
    },
    git: { headRevs: ["c0ffee", "c0ffee", "c0ffee", "f1x3d", "f1x3d", "f1x3d"] },
  });
  const app = await startInYours();
  assert.notEqual(app.step, "scaffold", app.note);
  // The fix got one more turn to pass the checks, like the first setup, then was dropped.
  assert.equal(asked.filter((entry) => entry.kind === "copilot-fix").length, 1);
  const told = sessions
    .get(sessions.list()[0]!.id)
    .messages.filter((entry) => entry.role === "user");
  assert.equal(told.length, 3);
  assert.match(told[2]?.content ?? "", /^`npm test` failed with exit code 1\. Fix it and commit/);
  assert.match(told[2]?.content ?? "", /the fix broke a test/);
  assert.equal(git.ran(/^git push origin .*-setup$/).length, 0);
  assert.equal(git.ran(/^gh pr edit .*--body-file/).length, 0);
  assert.equal(git.ran(/^gh pr merge .*--match-head-commit c0ffee$/).length, 1);
});

test("a Copilot fix of a setup that asks a question instead leaves the setup to merge as first checked", async () => {
  const { git, startInYours } = setup({
    copilot: SETUP_REVIEW,
    models: { copilotFixes: [{ reply: "CHARTER QUESTION: Should stops be shared?" }] },
  });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(app.questions, []);
  assert.equal(git.ran(/^gh pr merge .*--match-head-commit c0ffee$/).length, 1);
});

test("a restart during Copilot's review of a setup waits for it again, and a new agent works through its comments", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const first = setup({
    file,
    copilot: SETUP_REVIEW,
    // The commit the first setup's checks pass on, then the one the fix's do.
    git: { headRevs: ["c0ffee", "c0ffee", "c0ffee", "f1x3d", "f1x3d", "f1x3d"] },
  });
  const { deps, git, asked, reviewed, sessions } = first;
  const review = deps.autopilot.reviewByCopilot;
  // The dashboard shuts down while it waits for Copilot's review.
  deps.autopilot.reviewByCopilot = async () => {
    first.orchestrator.stop();
    throw new Error("The dashboard is shutting down");
  };
  await first.startInYours();
  const saved = JSON.parse(readFileSync(file, "utf8")) as { apps: App[] };
  assert.equal(saved.apps[0]?.setupPr?.copilot, true);
  assert.equal(saved.apps[0]?.setupPr?.sha, "c0ffee");
  assert.equal(git.ran(/^gh pr merge/).length, 0);

  // The fresh checkout of the setup's branch has its app file.
  deps.autopilot.reviewByCopilot = review;
  deps.exec = async (command, args, options) => {
    if (command === "git" && args[0] === "checkout" && args[1] === "--detach") {
      mkdirSync(path.join(options.cwd, ".switchboard"), { recursive: true });
      writeFileSync(path.join(options.cwd, ".switchboard", "app.json"), JSON.stringify(APP_FILE));
    }
    return git.exec(command, args, options);
  };
  const restarted = new Orchestrator({ ...deps, file });
  restarted.start();
  await restarted.idle();
  const app = restarted.view().apps[0] as App;
  restarted.stop();
  assert.equal(app.step, "done", app.note);

  // Copilot's review of the commit that was checked was waited for again, and nothing set up again.
  assert.deepEqual(
    reviewed.map((pr) => pr.sha),
    ["c0ffee"],
  );
  assert.equal(git.ran(/^gh pr create .*--base autopilot-develop/).length, 1);
  assert.deepEqual(
    asked.slice(0, 2).map((entry) => entry.kind),
    ["setup", "copilot-fix"],
  );
  // A new agent, told what the setup is, worked in a fresh checkout of that commit.
  assert.match(asked[1]?.text ?? "", /^GitHub Copilot reviewed the pull request/);
  assert.match(asked[1]?.text ?? "", /You're in a worktree of the pull request that sets up/);
  assert.equal(git.ran(/^git checkout --detach c0ffee$/).length, 1);
  assert.equal(sessions.list().length, 2);
  assert.ok(sessions.list().every((session) => /setup of Trip sharing/.test(session.held ?? "")));
  // Its fix passed the same checks, replaced anything pushed before the restart, and merged.
  assert.deepEqual(first.checked.slice(0, 4), [...APP_FILE.checks, ...APP_FILE.checks]);
  assert.equal(
    git.ran(/^git push --force origin f1x3d:refs\/heads\/switchboard\/trip-sharing-setup$/).length,
    1,
  );
  assert.equal(git.ran(/^gh pr merge .*--match-head-commit f1x3d$/).length, 1);
  assert.deepEqual(readdirSync(deps.worktrees), []);
});

test("a setup's pull request saved after Copilot's review, or before that was recorded, merges after a restart", async () => {
  for (const copilot of [false, undefined]) {
    const file = path.join(tempDir("apps-state-"), "apps.json");
    const { deps, git, reviewed, startInYours } = setup({
      file,
      git: { failures: [{ pattern: /^gh pr merge/, times: 1 }] },
    });
    await startInYours();
    const saved = JSON.parse(readFileSync(file, "utf8")) as { apps: App[] };
    const pr = saved.apps[0]?.setupPr;
    assert.equal(pr?.copilot, false);
    if (copilot === undefined) delete pr.copilot;
    Object.assign(saved.apps[0] as App, { retryAt: 0 });
    writeFileSync(file, JSON.stringify(saved));
    const restarted = new Orchestrator(deps);
    restarted.wake();
    await restarted.idle();
    const [app] = restarted.view().apps;
    assert.equal(app?.step, "done", app?.note ?? "");
    assert.equal(reviewed.length, 1, String(copilot));
    assert.equal(git.ran(/^gh pr merge .*--match-head-commit c0ffee$/).length, 2);
  }
});

test("a setup's pull request closed while Copilot's review waited starts over without waiting again", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { deps, reviewed, startInYours } = setup({
    file,
    git: { failures: [{ pattern: /^gh pr merge/, times: 1 }] },
  });
  await startInYours();
  const saved = JSON.parse(readFileSync(file, "utf8")) as { apps: App[] };
  Object.assign(saved.apps[0]?.setupPr ?? {}, { copilot: true });
  Object.assign(saved.apps[0] as App, { retryAt: 0 });
  writeFileSync(file, JSON.stringify(saved));
  const exec = deps.exec;
  deps.exec = async (command, args, options) =>
    command === "gh" && args[0] === "pr" && args[1] === "view"
      ? JSON.stringify({ state: "CLOSED", title: "Set up Trip sharing" })
      : exec(command, args, options);
  const restarted = new Orchestrator(deps);
  restarted.wake();
  await restarted.idle();
  const [app] = restarted.view().apps;
  assert.match(app?.note ?? "", /was closed without merging, so the setup starts over/);
  assert.equal(reviewed.length, 1);
});

test("a setup you merged yourself counts, and one you closed starts over", async () => {
  const merged = setup({ git: { prState: "MERGED" } });
  assert.equal((await merged.startInYours()).step, "done");
  assert.equal(merged.git.ran(/^gh pr merge/).length, 0);

  const closed = setup({ git: { prState: "CLOSED" } });
  const app = await closed.startInYours();
  assert.equal(app.step, "scaffold");
  assert.equal(app.setupPr, null);
  assert.match(app.note, /was closed without merging, so the setup starts over/);
  await closed.retry();
  assert.equal(closed.asked.filter((entry) => entry.kind === "setup").length, 2);
});

test("a setup of your repo that needs a decision asks you, and opens no pull request", async () => {
  const { orchestrator, git, asked, settle, startInYours } = setup({
    models: {
      setup: [
        { reply: "CHARTER QUESTION: Public links?", writeAppFile: false },
        { reply: "Set up." },
      ],
    },
  });
  const waiting = await startInYours();
  assert.equal(waiting.step, "scaffold");
  assert.equal(waiting.questions[0]?.text, "Public links?");
  assert.equal(git.ran(/^gh pr/).length, 0);
  orchestrator.answer(waiting.id, waiting.questions[0]?.id, "Yes.");
  const app = await settle();
  assert.equal(app.step, "done", app.note);
  assert.match(git.charter() ?? "", /- \*\*Public links\?\*\* Yes\.\n$/);
  assert.equal(asked.filter((entry) => entry.kind === "setup").length, 2);
});

test("a repo of yours that's set up already needs no pull request", async () => {
  const { git, startInYours } = setup({ git: { revs: "ba5e\nba5e\n", ahead: 0 } });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  assert.deepEqual(app.checks, APP_FILE.checks);
  assert.equal(git.ran(/^gh pr/).length, 0);
});

test("a setup's pull request a restart forgot about is found again", async () => {
  const { git, startInYours } = setup({
    git: {
      failures: [
        {
          pattern: /^gh pr create/,
          times: 1,
          output:
            'a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/me/trip-planner/pull/4',
        },
      ],
    },
  });
  const app = await startInYours();
  assert.equal(app.step, "done", app.note);
  assert.equal(git.ran(/^gh pr merge https:\/\/github\.com\/me\/trip-planner\/pull\/4 /).length, 1);
});

test("only a git repo of yours, not in use and not Model Switchboard's own, can be built in", async () => {
  const { orchestrator, deps, folder, yours, startInYours } = setup();
  const own = path.join(folder, "model-switchboard");
  mkdirSync(path.join(own, ".git"), { recursive: true });
  mkdirSync(path.join(folder, "notes"));
  // A worktree's .git is a file: it isn't offered, since its main checkout is.
  mkdirSync(path.join(folder, "worktree"));
  writeFileSync(path.join(folder, "worktree", ".git"), "gitdir: elsewhere\n");
  mkdirSync(path.join(yours, ".git"), { recursive: true });
  deps.ownFolder = own;
  const trip = { name: "trip-app", path: yours };
  assert.deepEqual(orchestrator.repos([folder]), [{ ...trip, usedBy: null }]);

  const refused = (input: unknown, status: number, why: RegExp) =>
    assert.rejects(
      async () => orchestrator.create({ name: "Sharing", charter: CHARTER, folder: input }),
      (error: AppError) => error.status === status && why.test(error.message),
    );
  await refused(own, 400, /Model Switchboard's own repo/);
  await refused(path.join(folder, "notes"), 400, /isn't in a git repo/);
  await refused(path.join(folder, "gone"), 400, /a folder that exists/);
  for (const input of ["trip-app", "", 5]) await refused(input, 400, /full path/);
  assert.deepEqual(orchestrator.view().apps, []);

  deps.ownFolder = undefined;
  await startInYours();
  await refused(yours, 409, /Trip sharing is built in that repo/);
  assert.deepEqual(orchestrator.repos([folder]), [
    { name: "model-switchboard", path: own, usedBy: null },
    { ...trip, usedBy: "Trip sharing" },
  ]);
  // The next one can be drafted there meanwhile, but not started.
  const next = { name: "Trip export", charter: CHARTER, folder: yours };
  await refused(yours, 409, /Trip sharing is built in that repo/);
  await orchestrator.create({ ...next, draft: true });
  await assert.rejects(
    async () => orchestrator.startDraft("trip-export"),
    /Trip sharing is built in that repo/,
  );
  assert.equal(orchestrator.view().apps[0]?.step, "draft");
  orchestrator.remove("trip-sharing");
  assert.equal((await orchestrator.startDraft("trip-export")).apps[0]?.step, "create");
  await orchestrator.idle();
});

test("another clone of Model Switchboard is refused before anything is pushed to it", async () => {
  // Both folders are the same repo on GitHub.
  const { deps, git, startInYours } = setup();
  deps.ownFolder = tempDir("own-");
  const app = await startInYours();
  assert.equal(app.step, "create");
  assert.match(app.note, /can't be built in Model Switchboard's own repo/);
  assert.equal(git.ran(/^git push/).length, 0);
});

test("a repo of yours isn't touched while which repo Model Switchboard's own is can't be told", async () => {
  const { deps, git, startInYours, retry } = setup();
  const own = tempDir("own-");
  deps.ownFolder = own;
  let down = true;
  deps.exec = async (file, args, options) => {
    if (down && file === "gh" && options.cwd === own) {
      throw new ExecError("gh repo failed: error connecting to api.github.com", "");
    }
    return git.exec(file, args, options);
  };
  let app = await startInYours();
  assert.equal(app.step, "create");
  assert.match(app.note, /couldn't tell which GitHub repo Model Switchboard's own is/);
  assert.equal(git.ran(/^git push/).length, 0);
  // Once it can be told, it's the same repo, so this one is refused.
  down = false;
  app = await retry();
  assert.match(app.note, /can't be built in Model Switchboard's own repo/);
  assert.equal(git.ran(/^git push/).length, 0);
});

test("two clones of one GitHub repo can't both have an app", async () => {
  // A question keeps the first at its setup. Every folder here is the same repo on GitHub.
  const { orchestrator, git, folder, startInYours, retry } = setup({
    models: { setup: [{ reply: "CHARTER QUESTION: Public links?", writeAppFile: false }] },
  });
  const first = await startInYours();
  assert.equal(first.step, "scaffold");
  const pushes = git.ran(/^git push/).length;

  const clone = path.join(folder, "trip-app-clone");
  mkdirSync(path.join(clone, ".git"), { recursive: true });
  await orchestrator.create({ name: "Trip export", charter: CHARTER, folder: clone });
  await orchestrator.idle();
  const second = () => orchestrator.view().apps.find((app) => app.id === "trip-export");
  assert.equal(second()?.step, "create");
  assert.equal(second()?.repo, null);
  assert.match(
    second()?.note ?? "",
    /Trip sharing is built in me\/trip-planner, which .*trip-app-clone is another clone of/,
  );
  assert.equal(git.ran(/^git push/).length, pushes);

  orchestrator.remove(first.id);
  await retry();
  assert.equal(second()?.repo, "me/trip-planner");
});

test("a setup of your repo whose checks change what's checked out goes back to the agent", async () => {
  const told = (run: ReturnType<typeof setup>) =>
    run.sessions
      .get(run.sessions.list()[0]!.id)
      .messages.filter((entry) => entry.role === "user")
      .map((entry) => entry.content);

  // Files the repo holds: the first check changes one, until the agent commits it.
  const files = setup({ git: { changed: [" M package-lock.json\0"] } });
  assert.equal((await files.startInYours()).step, "done");
  assert.match(told(files)[1] ?? "", /^`npm ci` changed files that are in the repo\. Fix it/);
  assert.match(told(files)[1] ?? "", / M package-lock\.json$/m);
  assert.equal(files.checked.filter((command) => command === "npm ci").length, 3);

  // Their names reach the agent as they are, also when they aren't ASCII.
  const named = setup();
  const real = withRealFiles(named.git.exec, ["café.lock", "naïve.lock"], /^status .*=no$/);
  let first = true;
  named.deps.exec = (file, args, options) => {
    if (!first || !args.includes("--untracked-files=no")) {
      return named.git.exec(file, args, options);
    }
    first = false;
    return real(file, args, options);
  };
  assert.equal((await named.startInYours()).step, "done");
  assert.match(told(named)[1] ?? "", /It changed:\n\n D café\.lock\n D naïve\.lock$/m);

  // The commit: a check commits every time it runs, so the setup is never merged.
  const moving = setup();
  let head = 0;
  moving.deps.exec = async (file, args, options) => {
    if (file === "git" && args.join(" ") === "rev-parse HEAD") return `c0mm1t${head}\n`;
    return moving.git.exec(file, args, options);
  };
  const { runCheck } = moving.deps;
  moving.deps.runCheck = (command, cwd, signal) => {
    if (command === "npm test") head += 1;
    return runCheck(command, cwd, signal);
  };
  const app = await moving.startInYours();
  assert.equal(app.step, "scaffold");
  assert.match(app.note, /^The setup step failed: `npm test` left another commit checked out\./);
  assert.match(told(moving)[1] ?? "", /It was at c0mm1t0 and is now at c0mm1t1\./);
  assert.equal(moving.git.ran(/^gh pr/).length, 0);
});

test("a setup checked against an older main branch starts over instead of merging", async () => {
  const { git, asked, startInYours, retry } = setup({
    git: {
      failures: [
        { pattern: /^git merge-base --is-ancestor origin\/autopilot-develop c0ffee$/, times: 1 },
      ],
    },
  });
  let app = await startInYours();
  assert.equal(app.step, "scaffold");
  assert.equal(app.setupPr, null);
  assert.equal(app.acceptance, null, "its tests never reached the app's branch");
  assert.match(
    app.note,
    /autopilot-develop moved on after the setup was checked, so the setup starts over/,
  );
  assert.equal(git.ran(/^gh pr merge/).length, 0);

  app = await retry();
  assert.equal(app.step, "done", app.note);
  assert.equal(asked.filter((entry) => entry.kind === "setup").length, 2);
  assert.ok(asked.every((entry) => !/^Set up this repo again/.test(entry.text)));
  assert.equal(git.ran(/^gh pr merge/).length, 1);
});

test("a setup GitHub won't merge, since the main branch moved just then, starts over", async () => {
  const { deps, git, asked, startInYours, retry } = setup({
    git: { failures: [{ pattern: /^gh pr merge/, times: 1, output: "not up to date" }] },
  });
  let looks = 0;
  deps.exec = async (file, args, options) => {
    if (file === "git" && args[0] === "merge-base") {
      looks += 1;
      if (looks === 2) throw new ExecError("git merge-base failed", "");
    }
    return git.exec(file, args, options);
  };
  let app = await startInYours();
  assert.match(app.note, /couldn't merge .*not up to date/);
  app = await retry();
  assert.match(
    app.note,
    /autopilot-develop moved on after the setup was checked, so the setup starts over/,
  );
  // A second failure in a row waits longer.
  clock.now += 5 * 60_000;
  app = await retry();
  assert.equal(app.step, "done", app.note);
  assert.equal(asked.filter((entry) => entry.kind === "setup").length, 2);
});

test("a setup's pull request saved before its purpose was has it in its title", async () => {
  for (const [title, revised] of [
    ["Bring Trip sharing's tests in line", true],
    ["Set up Trip sharing", false],
  ] as const) {
    const file = path.join(tempDir("apps-state-"), "apps.json");
    const { deps, git, startInYours } = setup({
      file,
      git: { failures: [{ pattern: /^gh pr merge/, times: 1 }] },
    });
    await startInYours();
    const saved = JSON.parse(readFileSync(file, "utf8")) as { apps: App[] };
    const pr = saved.apps[0]?.setupPr;
    assert.ok(pr);
    delete pr.revise;
    Object.assign(saved.apps[0] as App, { retryAt: 0 });
    writeFileSync(file, JSON.stringify(saved));
    deps.exec = async (command, args, options) =>
      command === "gh" && args[0] === "pr" && args[1] === "view"
        ? JSON.stringify({ state: "CLOSED", title })
        : git.exec(command, args, options);
    const restarted = new Orchestrator(deps);
    restarted.wake();
    await restarted.idle();
    const [app] = restarted.view().apps;
    assert.match(app?.note ?? "", /was closed without merging, so the setup starts over/);
    assert.equal(app?.revise, revised);
    assert.equal(app?.acceptance, revised ? ACCEPTANCE : null);
  }
});

test("an app taken off the list lets go of a setup session a restart cut short", async () => {
  const run = setup({
    models: { setup: [{ reply: "CHARTER QUESTION: Public links?", writeAppFile: false }] },
  });
  const app = await run.startInYours();
  const session = run.sessions.list()[0]!;
  assert.equal(run.orchestrator.holds(session.id), true);
  // As a restart leaves it: held, with nothing having sealed it.
  run.sessions.hold(session.id, "The app orchestrator is setting up Trip sharing here.");
  assert.match(run.sessions.reserved(session.folder!) ?? "", /holds this folder/);
  run.orchestrator.remove(app.id);
  assert.equal(run.orchestrator.holds(session.id), false);
  assert.equal(run.sessions.reserved(session.folder!), null);
});

test("a draft is saved and renamed with nothing made, then starts as any app", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { orchestrator, deps, git, folder, settle } = setup({ file });
  const drafted = await orchestrator.create({ name: "Trips", charter: "", draft: true });
  assert.equal(drafted.apps[0]?.step, "draft");
  await settle();
  orchestrator.wake();
  await settle();
  assert.equal(git.calls.length, 0);
  assert.equal(existsSync(path.join(folder, "trips")), false);

  await assert.rejects(async () => orchestrator.startDraft("trips"), /Write the app's charter/);
  await assert.rejects(
    async () => orchestrator.saveDraft("trips", { name: "", charter: "" }),
    /a name of 1/,
  );
  const saved = await orchestrator.saveDraft("trips", {
    name: "Trip planner",
    charter: CHARTER,
    was: { name: "Trips", charter: "", folder: null },
  });
  assert.equal(saved.id, "trip-planner");
  assert.deepEqual(await orchestrator.charter("trip-planner"), {
    charter: CHARTER,
    waiting: false,
  });
  assert.equal(saved.apps[0]?.charterWaiting, false, "a draft's charter waits for nothing");

  // It's there after a restart, and can be started then.
  const restarted = new Orchestrator(deps);
  assert.equal(restarted.view().apps[0]?.name, "Trip planner");
  await restarted.startDraft("trip-planner");
  await restarted.idle();
  assert.equal(restarted.view().apps[0]?.step, "done");
  const written = readFileSync(path.join(folder, "trip-planner", "CHARTER.md"), "utf8");
  assert.equal(written, `# Trip planner\n\n${CHARTER}\n`);
  await assert.rejects(async () => restarted.startDraft("trip-planner"), /has already started/);
  await assert.rejects(
    async () => restarted.saveDraft("trip-planner", { name: "X", charter: "" }),
    /has already started/,
  );
});

test("a draft that changed since you opened it isn't saved over", async () => {
  const { orchestrator, yours } = setup();
  mkdirSync(path.join(yours, ".git"), { recursive: true });
  await orchestrator.create({ name: "Trips", charter: CHARTER, draft: true });
  const opened = { name: "Trips", charter: CHARTER, folder: null };
  const stale = (error: AppError) =>
    error.status === 409 && /changed since you opened it/.test(error.message);
  // One tab changes the charter, then the other, which still has the old one, saves.
  const mine = { ...opened, charter: `${CHARTER}\n- Mine.` };
  await orchestrator.saveDraft("trips", { ...mine, was: opened });
  const theirs = { ...opened, charter: `${CHARTER}\n- Theirs.` };
  for (const was of [opened, { ...mine, name: "Trip" }, { ...mine, folder: yours }, undefined, 5]) {
    await assert.rejects(async () => orchestrator.saveDraft("trips", { ...theirs, was }), stale);
  }
  assert.equal((await orchestrator.charter("trips")).charter, mine.charter);

  // Space at the ends isn't a change, and the repo counts as part of the draft.
  const moved = { ...mine, folder: yours };
  await orchestrator.saveDraft("trips", {
    ...moved,
    was: { ...mine, charter: `${mine.charter}\n` },
  });
  await assert.rejects(async () => orchestrator.saveDraft("trips", { ...mine, was: mine }), stale);
  await orchestrator.saveDraft("trips", { ...theirs, was: moved });
  assert.equal((await orchestrator.charter("trips")).charter, theirs.charter);
});

test("drafts can't share a name, and one can be deleted", async () => {
  const { orchestrator } = setup();
  await orchestrator.create({ name: "Trips", charter: "", draft: true });
  await orchestrator.create({ name: "Maps", charter: "", draft: true });
  await assert.rejects(
    async () => orchestrator.saveDraft("maps", { name: "Trips", charter: "" }),
    /called trips/,
  );
  assert.deepEqual(
    orchestrator.remove("maps").apps.map((app) => app.id),
    ["trips"],
  );
});

const WRITTEN = "A planner.\n\n## Done when\n- You can add a stop.";

test("a model writes a draft's charter, then changes it as asked", async () => {
  const { orchestrator, asked, settle, stages } = setup({
    models: {
      charters: [`# Trips\n\n${WRITTEN}`, `${WRITTEN}\n- You can share it.`],
    },
  });
  await orchestrator.create({ name: "Trips", charter: "", draft: true });
  assert.throws(() => orchestrator.writeCharter("trips", "  "), /Say what you want built/);
  const writing = orchestrator.writeCharter("trips", "Plan a trip for two.");
  assert.equal(writing.apps[0]?.writing, true);
  // Nothing else changes it meanwhile.
  for (const change of [
    () => orchestrator.saveDraft("trips", { name: "Trips", charter: "Mine" }),
    () => orchestrator.startDraft("trips"),
    () => orchestrator.writeCharter("trips", "Again"),
    () => orchestrator.remove("trips"),
  ]) {
    await assert.rejects(async () => change(), /still writing the charter/);
  }
  const app = await settle();
  assert.equal(app.writing, false);
  assert.equal(app.step, "draft", "it waits for you to start it");
  assert.match(app.note, /wrote the charter\. Read it through/);
  assert.equal((await orchestrator.charter("trips")).charter, WRITTEN, "with no title");
  assert.deepEqual(stages("Write the charter"), ["charter"]);
  assert.match(asked[0]?.text ?? "", /an app to be built from scratch/);
  assert.match(asked[0]?.text ?? "", /Plan a trip for two\./);

  orchestrator.writeCharter("trips", "Let them share it.");
  await settle();
  assert.match(asked[1]?.text ?? "", /^Revise the charter of Trips/);
  assert.match(asked[1]?.text ?? "", /Let them share it\.[^]*You can add a stop\./);
  assert.match((await orchestrator.charter("trips")).charter, /You can share it\.$/);
});

test("a charter for a repo you have is written from what the repo says about itself", async () => {
  const { orchestrator, git, asked, askedWith, yours, settle } = setup({
    models: { charters: [WRITTEN] },
    git: { files: "README.md\0src/app.ts\0" },
  });
  mkdirSync(path.join(yours, ".git"), { recursive: true });
  await orchestrator.create({ name: "Sharing", charter: "", folder: yours, draft: true });
  orchestrator.writeCharter("sharing", "Let people share a trip.");
  await settle();
  const text = asked[0]?.text ?? "";
  assert.match(text, /a repo that already holds a working app/);
  // You read and revise it before anything starts, and it's Markdown rather than JSON.
  assert.deepEqual(askedWith.get("charter"), { effort: "medium", replySchema: undefined });
  assert.match(text, /README\.md:\n\nThis is origin\/main:README\.md/);
  assert.match(text, /Its files:\n\nREADME\.md\nsrc\/app\.ts/);
  assert.doesNotMatch(text, /AGENTS\.md:/, "only files that are there are read");
  assert.equal(git.ran(/^git (push|commit|worktree)/).length, 0);
});

test("a charter for a repo you have is written from its files' real names", async () => {
  const { orchestrator, deps, git, asked, yours, settle } = setup({
    models: { charters: [WRITTEN] },
  });
  deps.exec = withRealFiles(git.exec, ["README.md", "src/café.ts"], /^ls-/);
  mkdirSync(path.join(yours, ".git"), { recursive: true });
  await orchestrator.create({ name: "Sharing", charter: "", folder: yours, draft: true });
  orchestrator.writeCharter("sharing", "Let people share a trip.");
  await settle();
  const text = asked[0]?.text ?? "";
  assert.match(text, /README\.md:\n\nThis is origin\/main:README\.md/);
  assert.match(text, /Its files:\n\nREADME\.md\nsrc\/café\.ts/);
});

test("a slow git doesn't hold up other requests while an app's repo is looked up", async () => {
  const { orchestrator, deps, yours } = setup();
  mkdirSync(path.join(yours, ".git"), { recursive: true });
  const waiting: Array<() => void> = [];
  deps.findCheckout = (folder) => new Promise((resolve) => waiting.push(() => resolve(folder)));

  const sharing = orchestrator.create({ name: "Sharing", charter: "", folder: yours, draft: true });
  // Git hasn't answered, and the dashboard still answers meanwhile.
  assert.equal(waiting.length, 1);
  assert.deepEqual(orchestrator.view().apps, []);
  await orchestrator.create({ name: "Trips", charter: "", draft: true });
  assert.deepEqual(
    orchestrator.view().apps.map((app) => app.name),
    ["Trips"],
  );
  waiting.shift()?.();
  assert.equal((await sharing).apps[0]?.name, "Sharing");

  // A draft removed while git answers isn't started after all.
  const starting = orchestrator.startDraft("sharing");
  orchestrator.remove("sharing");
  waiting.shift()?.();
  await assert.rejects(starting, (error: AppError) => error.status === 404);

  // Nor is one moved out of that repo meanwhile.
  const maps = orchestrator.create({ name: "Maps", charter: CHARTER, folder: yours, draft: true });
  waiting.shift()?.();
  await maps;
  const moving = orchestrator.startDraft("maps");
  const was = { name: "Maps", charter: CHARTER, folder: yours };
  await orchestrator.saveDraft("maps", { name: "Maps", charter: CHARTER, folder: null, was });
  waiting.shift()?.();
  await assert.rejects(moving, (error: AppError) => error.status === 409);
  assert.equal(orchestrator.view().apps.find((app) => app.name === "Maps")?.step, "draft");
});

test("a charter that isn't written leaves the draft as it was, and says why", async () => {
  // Neither reply says what done means.
  const { orchestrator, deps, settle } = setup({
    file: path.join(tempDir("apps-state-"), "apps.json"),
    models: { charters: ["A planner.", "## Goals\nPlan."] },
  });
  await orchestrator.create({ name: "Trips", charter: "Mine", draft: true });
  orchestrator.writeCharter("trips", "Plan a trip.");
  const app = await settle();
  assert.equal(app.writing, false);
  assert.match(app.note, /The charter wasn't written: no model wrote a charter/);
  assert.equal((await orchestrator.charter("trips")).charter, "Mine");

  // A restart partway lets you try again.
  const saved = JSON.parse(readFileSync(deps.file as string, "utf8")) as { apps: App[] };
  (saved.apps[0] as App).writing = true;
  writeFileSync(deps.file as string, JSON.stringify(saved));
  const restarted = new Orchestrator(deps).view().apps[0];
  assert.equal(restarted?.writing, false);
  assert.match(restarted?.note ?? "", /stopped before the charter was written/);
});

test("a model's charter is taken without a fence or title, and only if it says what done means", () => {
  assert.equal(parseCharter(WRITTEN), WRITTEN);
  assert.equal(parseCharter(`# Trips\n\n${WRITTEN}\n`), WRITTEN);
  assert.equal(parseCharter(`\`\`\`markdown\n${WRITTEN}\n\`\`\``), WRITTEN);
  assert.equal(parseCharter("A planner."), null);
  const snippet = "Run this:\n```npm test```\n\n## Done when\n- It passes.";
  assert.equal(parseCharter(snippet), snippet);
  assert.equal(parseCharter("```\n## Done when\n``` is how it starts"), null);
  assert.equal(parseCharter(`${WRITTEN}${"x".repeat(50_000)}`), null);
});

const EDITED = "# Trip planner\n\nFor three.\n\n## Done when\n- You can share a trip.\n";

test("an edit during a build goes in after it, and the acceptance tests follow before the next goal", async () => {
  const { orchestrator, deps, git, asked, start } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  let during: { pushed: string | null; waiting: boolean | undefined } | null = null;
  deps.autopilot = {
    ...deps.autopilot,
    buildIssue: async () => {
      const { charter } = await orchestrator.charter("trip-planner");
      const view = await orchestrator.editCharter("trip-planner", {
        charter: EDITED,
        was: charter,
      });
      during = { pushed: git.charter(), waiting: view.apps[0]?.charterWaiting };
      assert.deepEqual(await orchestrator.charter("trip-planner"), {
        charter: EDITED,
        waiting: true,
      });
      return { state: "merged", note: "", handback: null } as unknown as Build;
    },
  };
  const app = await start();
  assert.deepEqual(during, { pushed: `# Trip planner\n\n${CHARTER}\n`, waiting: true });
  assert.equal(app.step, "done");
  assert.equal(git.charter(), EDITED);
  assert.equal(git.ran(/^git commit -m Update the charter$/).length, 1);
  assert.deepEqual(
    asked.map((entry) => entry.kind),
    ["setup", "plan", "setup", "judge"],
  );
  assert.match(asked[2]?.text ?? "", /^Set up this repo again for Trip planner/);
  assert.match(asked[2]?.text ?? "", /in the repo's main checkout/);
  assert.match(asked[3]?.text ?? "", /For three\./);
  assert.equal(app.revise, false);
  assert.equal(orchestrator.view().apps[0]?.charterWaiting, false);
});

test("editing a finished app's charter sets it going again, in your repo by another pull request", async () => {
  const { orchestrator, git, asked, startInYours, settle } = setup();
  assert.equal((await startInYours()).step, "done");
  const { charter } = await orchestrator.charter("trip-sharing");
  await orchestrator.editCharter("trip-sharing", { charter: EDITED, was: charter });
  const app = await settle();
  assert.equal(app.step, "done");
  assert.equal(git.charter(), EDITED);
  const titles = git
    .ran(/^gh pr create .*--base autopilot-develop/)
    .map(({ args }) => args[args.indexOf("--title") + 1] ?? "");
  assert.deepEqual(titles, ["Set up Trip sharing", "Bring Trip sharing's tests in line"]);
  const again = asked.filter((entry) => entry.kind === "setup")[1]?.text ?? "";
  assert.match(
    again,
    /^Set up this repo again[^]*in a worktree of the branch this work is built on/,
  );
});

for (const what of ["whose pull request you close", "once the main branch has moved on"]) {
  test(`an edited charter's setup ${what} starts over, and still brings the tests in line`, async () => {
    const { orchestrator, deps, git, asked, startInYours, settle, retry } = setup();
    await startInYours();
    const closed = /close/.test(what);
    let first = true;
    deps.exec = async (file, args, options) => {
      const setupPr = args[0] === "pr" && args[1] === "view" && args[2]?.endsWith("/7");
      if (first && file === "gh" && setupPr) {
        if (closed) first = false;
        return JSON.stringify({ state: closed ? "CLOSED" : "OPEN" });
      }
      if (first && file === "git" && args[0] === "merge-base") {
        first = false;
        throw new ExecError("git merge-base failed", "");
      }
      return git.exec(file, args, options);
    };
    const { charter } = await orchestrator.charter("trip-sharing");
    await orchestrator.editCharter("trip-sharing", { charter: EDITED, was: charter });
    const waiting = await settle();
    assert.equal(waiting.step, "scaffold");
    assert.equal(waiting.revise, true);
    assert.equal(waiting.acceptance, ACCEPTANCE, "the first setup's tests are still there");
    assert.equal((await retry()).step, "done");
    const setups = asked.filter((entry) => entry.kind === "setup").map((entry) => entry.text);
    assert.equal(setups.length, 3);
    assert.ok(setups.slice(1).every((text) => text.startsWith("Set up this repo again")));
  });
}

test("an edit of a charter that has changed since is refused, and one that changes nothing does nothing", async () => {
  const { orchestrator, git, start } = setup();
  await start();
  const { charter } = await orchestrator.charter("trip-planner");
  const before = git.ran(/^git push/).length;
  const conflict = (error: AppError) =>
    error.status === 409 && /changed while you were editing/.test(error.message);
  for (const was of ["Something older", undefined]) {
    await assert.rejects(
      orchestrator.editCharter("trip-planner", { charter: EDITED, was }),
      conflict,
    );
  }
  await assert.rejects(
    orchestrator.editCharter("trip-planner", { charter: "  ", was: charter }),
    /Write the app's charter/,
  );
  const same = await orchestrator.editCharter("trip-planner", { charter, was: charter });
  assert.equal(same.apps[0]?.charterWaiting, false);
  await orchestrator.idle();
  assert.equal(git.ran(/^git push/).length, before);
  await assert.rejects(orchestrator.charter("gone"), (error: AppError) => error.status === 404);
});

test("an edit waits while an app is paused, and answers go in with it", async () => {
  const { orchestrator, git, settle, start } = setup({
    models: {
      plans: [
        JSON.stringify({ title: "Add stops", goal: "Stops.", questions: ["Which currency?"] }),
      ],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
    builds: [null],
  });
  await start();
  orchestrator.setPaused("trip-planner", true);
  const { charter } = await orchestrator.charter("trip-planner");
  await orchestrator.editCharter("trip-planner", { charter: EDITED, was: charter });
  const question = orchestrator.view().apps[0]?.questions[0];
  orchestrator.answer("trip-planner", question?.id, "Euros.");
  await settle();
  assert.equal(git.charter(), charter, "nothing is pushed while it's paused");

  clock.now += 5 * 60_000;
  orchestrator.setPaused("trip-planner", false);
  assert.equal((await settle()).step, "done");
  assert.equal(
    git.charter(),
    `${EDITED.trimEnd()}\n\n## Decisions\n\n- **Which currency?** Euros.\n`,
  );
});

test("an edit whose charter changed on GitHub meanwhile asks you before it replaces that", async () => {
  const { orchestrator, deps, git, start, settle } = setup();
  await start();
  orchestrator.setPaused("trip-planner", true);
  const { charter } = await orchestrator.charter("trip-planner");
  await orchestrator.editCharter("trip-planner", { charter: "First try.\n", was: charter });
  // Edited again while it waits, which is still an edit of the same one.
  await orchestrator.editCharter("trip-planner", { charter: EDITED, was: "First try.\n" });
  const pushes = git.ran(/^git push/).length;
  let remote: string | null = `${charter}- Changed on GitHub.\n`;
  deps.exec = async (file, args, options) =>
    remote !== null && args.join(" ") === "show origin/main:CHARTER.md"
      ? remote
      : git.exec(file, args, options);
  orchestrator.setPaused("trip-planner", false);
  const waiting = await settle();
  const [question] = waiting.questions;
  assert.match(
    question?.text ?? "",
    /The charter in the repo changed after you started editing it/,
  );
  assert.equal(question?.blocking, true);
  assert.equal(waiting.step, "done", "nothing else happens until you've looked");
  assert.equal(git.ran(/^git push/).length, pushes);
  assert.deepEqual(await orchestrator.charter("trip-planner"), { charter: EDITED, waiting: true });

  // It changes once more before you go on, so you're asked again.
  remote = `${charter}- And again.\n`;
  orchestrator.answer("trip-planner", question?.id, "");
  const again = (await settle()).questions[1];
  assert.equal(again?.answered, false);
  assert.equal(git.ran(/^git push/).length, pushes);

  orchestrator.answer("trip-planner", again?.id, "");
  await settle();
  remote = null;
  assert.equal(git.charter(), EDITED);
  const commits = git.ran(/^git commit -m Update the charter$/);
  assert.ok(commits.length >= 1);
});

test("an edit isn't taken while an answer is being added to the charter", async () => {
  const { orchestrator, deps, git, start, settle } = setup({
    models: {
      plans: [
        JSON.stringify({ title: "Add stops", goal: "Stops.", questions: ["Which currency?"] }),
      ],
    },
    checks: { [ACCEPTANCE]: failing("not yet") },
  });
  const app = await start();
  const { charter } = await orchestrator.charter("trip-planner");
  let refused: unknown = null;
  deps.exec = async (file, args, options) => {
    if (file === "git" && args[0] === "push" && options.cwd.includes("-charter-")) {
      // The charter read now doesn't have the answer yet.
      await orchestrator
        .editCharter("trip-planner", { charter: EDITED, was: charter })
        .catch((error: unknown) => (refused = error));
    }
    return git.exec(file, args, options);
  };
  orchestrator.answer("trip-planner", app.questions[0]?.id, "Euros.");
  await settle();
  assert.ok(refused instanceof AppError);
  assert.equal(refused.status, 409);
  assert.match(refused.message, /being changed in the repo\. Save again in a moment/);
  assert.match(git.charter() ?? "", /- \*\*Which currency\?\*\* Euros\.\n$/);
  assert.equal(orchestrator.view().apps[0]?.charterWaiting, false);
});

const plans = (...titles: string[]) =>
  JSON.stringify({ goals: titles.map((title) => ({ title, goal: `${title}.` })) });

/** Builds that each wait for the test to end them, and what they were asked for. */
function heldBuilds(deps: OrchestratorDeps) {
  const ends = new Map<number, (outcome: Partial<Build>) => void>();
  const started: number[] = [];
  deps.autopilot = {
    ...deps.autopilot,
    buildIssue: (_repo, issue) =>
      new Promise((resolve) => {
        started.push(issue);
        ends.set(issue, (outcome) => {
          ends.delete(issue);
          resolve({ note: "", handback: null, ...outcome } as Build);
        });
      }),
  };
  const going = () => [...ends.keys()].sort((a, b) => a - b);
  const end = (issue: number, outcome: Partial<Build> = { state: "merged" }) =>
    ends.get(issue)?.(outcome);
  return { started, going, end };
}

/** Waits until something is so, for work that goes on while other work is held. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`never happened: ${what}`);
}

test("goals that don't need each other are built at once, and more are planned as each merges", async () => {
  const { orchestrator, deps, asked, git, settle } = setup({
    atOnce: 3,
    models: { plans: [plans("Add stops", "Add costs"), plans("Share trips"), plans()] },
    checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b"), ...failing("c")] },
  });
  const { started, going, end } = heldBuilds(deps);
  const now = () => orchestrator.view().apps[0] as App;
  await orchestrator.create({ name: "Trip planner", charter: CHARTER });

  await until(() => going().length === 2, "both goals are built");
  assert.deepEqual(going(), [1, 2], "both, with neither over");
  assert.equal(now().step, "build");
  assert.equal(now().note, "Building #1 Add stops and #2 Add costs");
  const planned = () => asked.filter((entry) => entry.kind === "plan").map((entry) => entry.text);
  assert.match(
    planned()[0] ?? "",
    /Pick the next goals: up to 3, all to be built at the same time/,
  );
  assert.match(planned()[0] ?? "", /built side by side with every other goal you pick, by agents/);

  // One merges: the app is checked and another goal planned while the other is still built.
  end(1);
  await until(() => going().includes(3), "a third goal is built beside the second");
  assert.deepEqual(going(), [2, 3]);
  assert.match(planned()[1] ?? "", /Pick the next goals: up to 2/);
  assert.match(planned()[1] ?? "", /#1 Add stops \(merged\)\n- #2 Add costs \(in progress\)/);
  assert.match(
    planned()[1] ?? "",
    /side by side with every other goal you pick and every goal in progress/,
  );
  assert.throws(() => orchestrator.remove("trip-planner"), /A step is running/);

  // Nothing more can start beside the last one, so it's waited for.
  end(2);
  await until(() => planned().length === 3 && now().step === "build", "the third plan");
  assert.deepEqual(going(), [3]);
  assert.equal(now().note, "Building #3 Share trips");

  end(3);
  const app = await settle();
  assert.equal(app.step, "done");
  assert.deepEqual(started, [1, 2, 3]);
  assert.equal(git.issues.size, 3);
  assert.ok(app.goals.every((goal) => goal.state === "merged"));
});

test("with room for one build, one goal is planned at a time however many are picked", async () => {
  const { asked, git, start } = setup({
    models: { plans: [plans("Add stops", "Add costs")] },
    checks: { [ACCEPTANCE]: failing("a") },
  });
  const app = await start();
  assert.equal(app.step, "done");
  assert.equal(git.issues.size, 1);
  const text = asked.find((entry) => entry.kind === "plan")?.text ?? "";
  assert.match(text, /Pick the next goal\./);
  assert.doesNotMatch(text, /side by side/);
});

test("a goal that needs you doesn't hold the others, and an answer sends only it on", async () => {
  const { orchestrator, deps, settle } = setup({
    atOnce: 2,
    models: { plans: [plans("Add stops", "Add costs"), plans()] },
    checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b")] },
    config: { goalTries: 1 },
  });
  const { started, going, end } = heldBuilds(deps);
  const now = () => orchestrator.view().apps[0] as App;
  await orchestrator.create({ name: "Trip planner", charter: CHARTER });
  await until(() => going().length === 2, "both goals are built");

  end(1, { state: "needs-you", note: "The agent's run failed." });
  await until(() => now().questions.length === 1, "it asks you");
  assert.equal(now().questions[0]?.issue, 1);
  assert.deepEqual(going(), [2], "the other is still being built");
  end(2);
  await settle();
  assert.equal(now().goals[1]?.state, "merged", "and merges");
  assert.equal(now().step, "build");
  assert.equal(now().note, "Waiting for you on #1 Add stops");

  orchestrator.answer("trip-planner", now().questions[0]?.id, "");
  await until(() => going().includes(1), "it's built again");
  assert.deepEqual(started, [1, 2, 1]);
  end(1);
  assert.equal((await settle()).step, "done");
});

test("an app isn't done while a goal is still being built, whatever the judge says", async () => {
  const { orchestrator, deps, asked, settle } = setup({
    atOnce: 2,
    models: { plans: [plans("Add stops", "Add costs")] },
    checks: { [ACCEPTANCE]: failing("a") },
  });
  const { going, end } = heldBuilds(deps);
  const now = () => orchestrator.view().apps[0] as App;
  const judged = () => asked.filter((entry) => entry.kind === "judge").length;
  await orchestrator.create({ name: "Trip planner", charter: CHARTER });
  await until(() => going().length === 2, "both goals are built");
  end(1);
  await until(() => judged() === 1 && now().step === "build", "the app is judged");
  assert.match(now().note, /^The app meets its charter so far\. Building #2 Add costs$/);
  end(2);
  assert.equal((await settle()).step, "done");
  assert.equal(judged(), 2, "judged again with the last goal in");
});

test("a goal that merges while the app is checked has it checked again", async () => {
  const { orchestrator, deps, checked, settle } = setup({
    atOnce: 2,
    models: { plans: [plans("Add stops", "Add costs")] },
    checks: { [ACCEPTANCE]: failing("a") },
  });
  const { going, end } = heldBuilds(deps);
  const runCheck = deps.runCheck;
  deps.runCheck = async (...args) => {
    // The second goal merges partway through the check the first one's merge started.
    if (args[0] === ACCEPTANCE && going().length === 1) end(2);
    return runCheck(...args);
  };
  await orchestrator.create({ name: "Trip planner", charter: CHARTER });
  await until(() => going().length === 2, "both goals are built");
  end(1);
  assert.equal((await settle()).step, "done");
  assert.equal(checked.filter((command) => command === ACCEPTANCE).length, 3);
});

for (const [what, maxGoals] of [
  ["asks for more goals", 2],
  ["plans new ones", 10],
] as const) {
  test(`an app whose last goal merged during a check that fails is checked again before it ${what}`, async () => {
    const { orchestrator, deps, asked, checked, settle } = setup({
      atOnce: 2,
      models: { plans: [plans("Add stops", "Add costs")] },
      checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b")] },
      config: { maxGoals },
    });
    const { started, going, end } = heldBuilds(deps);
    const runCheck = deps.runCheck;
    deps.runCheck = async (...args) => {
      // The last goal merges partway through the check the first one's merge started.
      if (args[0] === ACCEPTANCE && going().length === 1) {
        end(2);
        await until(
          () => orchestrator.view().apps[0]?.goals[1]?.state === "merged",
          "the last goal merges",
        );
      }
      return runCheck(...args);
    };
    await orchestrator.create({ name: "Trip planner", charter: CHARTER });
    await until(() => going().length === 2, "both goals are built");
    end(1);
    const app = await settle();
    assert.equal(app.step, "done");
    assert.deepEqual(app.questions, []);
    assert.deepEqual(started, [1, 2]);
    assert.equal(asked.filter((entry) => entry.kind === "plan").length, 1);
    assert.equal(checked.filter((command) => command === ACCEPTANCE).length, 3);
  });
}

test("an edit of the charter waits for every goal being built, and no new one starts first", async () => {
  const { orchestrator, deps, git, asked, settle } = setup({
    atOnce: 2,
    models: { plans: [plans("Add stops", "Add costs")] },
    checks: { [ACCEPTANCE]: failing("a") },
  });
  const { going, end } = heldBuilds(deps);
  await orchestrator.create({ name: "Trip planner", charter: CHARTER });
  await until(() => going().length === 2, "both goals are built");
  const { charter } = await orchestrator.charter("trip-planner");
  await orchestrator.editCharter("trip-planner", { charter: EDITED, was: charter });
  end(1);
  await until(() => orchestrator.view().apps[0]?.step === "check", "the first merges");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(git.charter(), charter, "not while the second is built against the old tests");
  end(2);
  assert.equal((await settle()).step, "done");
  assert.equal(git.charter(), EDITED);
  assert.deepEqual(
    asked.map((entry) => entry.kind),
    ["setup", "plan", "setup", "judge"],
  );
});

test("an app saved while one goal was being rewritten asks you before rewriting it", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { deps, asked, start } = setup({
    file,
    models: {
      plans: [plan("Add stops")],
      rewrites: [JSON.stringify({ goal: "Fewer stops.\n\nDone when:\n- One." })],
    },
    checks: { [ACCEPTANCE]: failing("a") },
    builds: [null],
  });
  await start();
  const saved = JSON.parse(readFileSync(file, "utf8")) as { apps: Record<string, unknown>[] };
  Object.assign(saved.apps[0]!, { step: "answer", handback: "It can't be met.", retryAt: 0 });
  writeFileSync(file, JSON.stringify(saved));
  clock.now += 10 * 60_000;
  const restarted = new Orchestrator(deps);
  restarted.start();
  await restarted.idle();
  // Saved by a version that rewrote goals by itself: it isn't rewritten until you answer.
  assert.equal(asked.filter((entry) => entry.kind === "rewrite").length, 0);
  const waiting = restarted.view().apps[0]!;
  assert.match(waiting.note, /The last build said: It can't be met\./);
  restarted.answer(waiting.id, waiting.questions[0]?.id, "Fewer stops.");
  await restarted.idle();
  restarted.stop();
  assert.match(asked.find((entry) => entry.kind === "rewrite")?.text ?? "", /It can't be met\./);
  assert.equal(restarted.view().apps[0]?.step, "done");
});

test("a goal keeps the session and pull request of its last build", async () => {
  const prUrl = "https://github.com/me/trip-planner/pull/9";
  const { orchestrator, start, settle } = setup({
    models: { plans: [plan("Add stops")] },
    checks: { [ACCEPTANCE]: failing("not yet") },
    builds: [
      { state: "needs-you", sessionId: "first", prUrl: null },
      { state: "merged", sessionId: "second", prUrl },
    ],
  });
  const first = await start();
  assert.equal(first.goals[0]?.sessionId, "first");
  assert.equal(first.goals[0]?.prUrl, null);
  clock.now += 10 * 60_000;
  orchestrator.wake();
  const [goal] = (await settle()).goals;
  assert.equal(goal?.state, "merged");
  assert.equal(goal?.sessionId, "second");
  assert.equal(goal?.prUrl, prUrl);
});

test("a new app's charter can be edited before its repo is made", async () => {
  const { orchestrator, git, folder, start, retry } = setup({
    git: { failures: [{ pattern: /^gh repo create/, times: 1 }] },
  });
  assert.equal((await start()).step, "create");
  const { charter } = await orchestrator.charter("trip-planner");
  assert.equal(charter, `# Trip planner\n\n${CHARTER}\n`);
  await orchestrator.editCharter("trip-planner", { charter: EDITED, was: charter });
  assert.equal(readFileSync(path.join(folder, "trip-planner", "CHARTER.md"), "utf8"), EDITED);
  const app = await retry();
  assert.equal(app.step, "done");
  assert.equal(git.ran(/^git commit -m Update the charter$/).length, 0);
});

/** A plan that starts some goals and queues more, each queued one with the goals it needs. */
const ahead = (
  now: string[],
  queue: { title: string; needs?: (string | number)[]; files?: string[]; size?: string }[],
  questions: string[] = [],
) =>
  JSON.stringify({
    goals: now.map((title) => ({ title, goal: `${title}.` })),
    queue: queue.map(({ title, needs = [], files = [], size }) => ({
      title,
      goal: `${title}.`,
      needs,
      files,
      size,
    })),
    questions,
  });

test("a merge starts the next queued goal without asking the planner again", async () => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { orchestrator, deps, asked, git, settle } = setup({
    file,
    config: { planAhead: 3 },
    models: {
      plans: [
        ahead(
          ["Add stops"],
          [
            { title: "Add costs", needs: [1], files: ["package.json"], size: "small" },
            { title: "Share trips", needs: ["2"] },
          ],
        ),
      ],
    },
    checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b"), ...failing("c")] },
  });
  const { going, end } = heldBuilds(deps);
  const now = () => orchestrator.view().apps[0] as App;
  await orchestrator.create({ name: "Trip planner", charter: CHARTER });

  await until(() => going().length === 1, "the first goal is built");
  assert.equal(git.issues.size, 1, "queued goals aren't filed until they start");
  const queue = now().queue?.goals ?? [];
  assert.deepEqual(
    queue.map((goal) => goal.title),
    ["Add costs", "Share trips"],
  );
  assert.deepEqual(queue[0]?.needs, ["#1"]);
  assert.deepEqual(queue[1]?.needs, [queue[0]?.key]);
  const saved = readFileSync(file, "utf8");
  assert.match(saved, /"title":"Add costs"/, "the queue is kept with the app");
  assert.doesNotMatch(saved, /A trip planner for two/, "without the charter");
  const planned = () => asked.filter((entry) => entry.kind === "plan").map((entry) => entry.text);
  assert.match(planned()[0] ?? "", /Then queue up to 3 more goals/);

  end(1);
  await until(() => going().includes(2), "the next queued goal is built");
  assert.equal(git.issues.get(2)?.title, "Add costs");
  assert.match(git.issues.get(2)?.body ?? "", /## Goal\n\nAdd costs\./);
  assert.match(git.issues.get(2)?.body ?? "", /## Start here\n\n.*\n\n- `package\.json`\n/);
  assert.equal(now().goals[1]?.size, "small", "with the size the planner gave it");
  assert.deepEqual(
    now().queue?.goals.map((goal) => goal.needs),
    [["#2"]],
    "a queued goal names a goal by its issue once it's filed",
  );
  end(2);
  await until(() => going().includes(3), "and the one after it");
  end(3);
  const app = await settle();
  assert.equal(app.step, "done");
  assert.equal(planned().length, 1, "the planner was asked once");
  assert.deepEqual(
    app.goals.map((goal) => goal.title),
    ["Add stops", "Add costs", "Share trips"],
  );
  assert.equal(app.queue, null);
});

test("an edit of the charter has the queue planned again, and the planner may keep a goal of it", async () => {
  const { orchestrator, deps, asked, git, start } = setup({
    config: { planAhead: 3 },
    models: {
      plans: [
        ahead(["Add stops"], [{ title: "Add costs", needs: [1] }]),
        JSON.stringify({ goals: [{ queued: 1 }], queue: [], questions: [] }),
      ],
    },
    checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b")] },
  });
  let edited = false;
  deps.autopilot = {
    ...deps.autopilot,
    buildIssue: async () => {
      if (!edited) {
        edited = true;
        const { charter } = await orchestrator.charter("trip-planner");
        await orchestrator.editCharter("trip-planner", { charter: EDITED, was: charter });
      }
      return { state: "merged", note: "", handback: null } as unknown as Build;
    },
  };
  const app = await start();
  assert.equal(app.step, "done");
  const planned = asked.filter((entry) => entry.kind === "plan").map((entry) => entry.text);
  assert.equal(planned.length, 2, "planned again after the edit");
  assert.match(planned[1] ?? "", /Goals you queued when last asked, not started yet:/);
  assert.match(planned[1] ?? "", /Q1\. Add costs \(needs #1\)\n\nAdd costs\./);
  assert.match(planned[1] ?? "", /You're asked again because the charter changed\./);
  assert.match(planned[1] ?? "", /For three\./, "from the edited charter");
  assert.equal(git.issues.get(2)?.title, "Add costs", "the kept goal is filed");
});

test("a goal handed back has the queue planned again before more of it starts", async () => {
  const { orchestrator, deps, asked, git, settle } = setup({
    atOnce: 2,
    config: { planAhead: 3 },
    models: {
      plans: [
        ahead(["Add stops", "Add costs"], [{ title: "Share trips", needs: [1] }]),
        ahead(["Add maps"], []),
        JSON.stringify({ goals: [], questions: [] }),
      ],
    },
    checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b"), ...failing("c")] },
  });
  const { going, end } = heldBuilds(deps);
  const now = () => orchestrator.view().apps[0] as App;
  await orchestrator.create({ name: "Trip planner", charter: CHARTER });
  await until(() => going().length === 2, "both goals are built");

  end(2, { state: "refine-goal", handback: "The goal contradicts itself." });
  await until(() => now().questions.length === 1, "it asks you about #2");
  end(1);
  await until(() => going().includes(3), "a goal is built beside the one waiting on you");
  const planned = asked.filter((entry) => entry.kind === "plan").map((entry) => entry.text);
  assert.equal(planned.length, 2, "the planner was asked again rather than the queue going on");
  assert.match(planned[1] ?? "", /Q1\. Share trips \(needs #1\)/);
  assert.match(
    planned[1] ?? "",
    /You're asked again because #2 Add costs came back to be refined\./,
  );
  assert.equal(git.issues.get(3)?.title, "Add maps", "the queue was dropped for a new goal");
  assert.equal(now().queue?.goals.length, 0);
  end(3);
  await settle();
});

test("an app check that fails a different command has the queue planned again", async () => {
  const { asked, git, start } = setup({
    config: { planAhead: 3 },
    models: {
      plans: [
        ahead(["Add stops"], [{ title: "Add costs", needs: [1] }]),
        JSON.stringify({ goals: [{ queued: 1 }], queue: [] }),
      ],
    },
    checks: {
      "npm test": [{ ok: true, code: 0, output: "ok" }, ...failing("3 failing")],
      [ACCEPTANCE]: failing("a"),
    },
  });
  const app = await start();
  assert.equal(app.step, "done");
  const planned = asked.filter((entry) => entry.kind === "plan").map((entry) => entry.text);
  assert.equal(planned.length, 2);
  assert.match(planned[1] ?? "", /You're asked again because the app check now fails `npm test`\./);
  assert.equal(git.issues.get(2)?.title, "Add costs");
});

test("with planAhead 0 nothing is queued, and the planner is asked after every merge", async () => {
  const { asked, git, start } = setup({
    models: {
      plans: [ahead(["Add stops"], [{ title: "Add costs", needs: [1] }]), plans("Add costs")],
    },
    checks: { [ACCEPTANCE]: [...failing("a"), ...failing("b")] },
  });
  const app = await start();
  assert.equal(app.step, "done");
  const planned = asked.filter((entry) => entry.kind === "plan").map((entry) => entry.text);
  assert.equal(planned.length, 2);
  assert.doesNotMatch(planned[0] ?? "", /queue/i);
  assert.equal(app.queue ?? null, null);
  assert.equal(git.issues.size, 2);
});

test("a plan's queue is read with what each goal needs", () => {
  assert.deepEqual(
    parsePlan(
      JSON.stringify({
        goals: [{ title: "Add stops", goal: "Stops." }, { queued: 1 }],
        queue: [
          { title: "Share trips", goal: "Share.", needs: [1, "#4", "Q1", "2", "x", 9] },
          { queued: 3 },
        ],
      }),
    ),
    {
      goals: [{ title: "Add stops", text: "Stops." }, { queued: 1 }],
      queue: [
        {
          title: "Share trips",
          text: "Share.",
          needs: [{ goal: 1 }, { issue: 4 }, { queued: 1 }, { goal: 2 }, { goal: 9 }],
        },
        { queued: 3 },
      ],
      questions: [],
    },
  );
  assert.deepEqual(parsePlan('{"goals": [], "queue": [{"title": "T", "goal": "G"}]}'), {
    goals: [],
    queue: [{ title: "T", text: "G" }],
    questions: [],
  });
});

/** Two apps saved to a file: a draft, whose charter is nowhere else, and a paused one. */
async function savedApps() {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const { deps, orchestrator } = setup({ file });
  await orchestrator.create({ name: "First", charter: "# First\n\nOnly kept here.", draft: true });
  await orchestrator.create({
    name: "Second",
    charter: "# Second\n\nAlso only here.",
    draft: true,
  });
  return { file, deps, saved: JSON.parse(readFileSync(file, "utf8")) as { apps: App[] } };
}

test("a truncated apps file is kept beside the one saved over it, and logged without its text", async (t) => {
  const { file, deps, saved } = await savedApps();
  const truncated = JSON.stringify(saved).slice(0, -20);
  writeFileSync(file, truncated);
  chmodSync(file, 0o640);
  const { mode } = statSync(file);
  const found = damagedState(t, file);

  const restarted = new Orchestrator(deps);
  assert.deepEqual(restarted.view().apps, []);
  assert.deepEqual(found.kept(), [], "reading moves nothing");
  assert.equal(readFileSync(file, "utf8"), truncated);
  assert.match(found.log(), /apps\.json isn't valid saved state/);

  await restarted.create({ name: "Third", charter: "# Third", draft: true });
  await restarted.create({ name: "Fourth", charter: "# Fourth", draft: true });
  assert.deepEqual(found.kept(), [truncated], "kept once");
  const copy = readdirSync(path.dirname(file)).find((name) => name.includes(".damaged-")) ?? "";
  assert.equal(statSync(path.join(path.dirname(file), copy)).mode, mode);
  assert.equal(new Orchestrator(deps).view().apps.length, 2);
  assert.doesNotMatch(found.log(), /Only kept here|only here/);
});

test("a damaged app is left out without dropping the others, and its file is kept", async (t) => {
  const { file, deps, saved } = await savedApps();
  const [first, second] = saved.apps as [App, App];
  const found = damagedState(t, file);
  const damaged = [
    null,
    "Only kept here",
    { ...second, goals: undefined },
    { ...second, goals: [null] },
    { ...second, step: "Only kept here" },
    { ...second, questions: [{ id: "q" }] },
  ];
  for (const entry of damaged) {
    writeFileSync(file, JSON.stringify({ apps: [entry, first] }));
    const { apps } = new Orchestrator(deps).view();
    assert.deepEqual(
      apps.map((app) => app.id),
      [first.id],
    );
  }
  assert.match(found.log(), /damaged entry, app 1 of 2/);

  const text = JSON.stringify({ apps: [{ ...second, goals: undefined }, first] });
  writeFileSync(file, text);
  const restarted = new Orchestrator(deps);
  restarted.setPaused(first.id, true);
  assert.deepEqual(found.kept(), [text]);
  assert.doesNotMatch(found.log(), /Only kept here|only here/);
});

test("an apps file that can't be read is logged and never replaced, and a missing one is just empty", async (t) => {
  const file = path.join(tempDir("apps-state-"), "apps.json");
  const found = damagedState(t, file);
  const { deps } = setup({ file });
  assert.equal(found.log(), "", "a missing file is nothing to report");

  // A folder in its place can't be read as a file on any OS.
  mkdirSync(file);
  const orchestrator = new Orchestrator(deps);
  assert.match(found.log(), /apps\.json can't be read/);
  await orchestrator.create({ name: "Third", charter: "# Third", draft: true });
  assert.match(found.log(), /Could not save apps/);
  assert.ok(statSync(file).isDirectory());
  assert.deepEqual(found.kept(), []);
});

test("the view says how many apps a damaged file lost, and where it's kept once it is", async (t) => {
  const { file, deps, saved } = await savedApps();
  assert.equal(new Orchestrator(deps).view().damage, null);
  const found = damagedState(t, file);
  const cases: [text: string, lost: number | "all"][] = [
    [JSON.stringify(saved).slice(0, -20), "all"],
    [JSON.stringify({ apps: { first: saved.apps[0] } }), "all"],
    [JSON.stringify({ apps: ["Only kept here", null, saved.apps[0]] }), 2],
  ];
  for (const [index, [text, lost]] of cases.entries()) {
    writeFileSync(file, text);
    const restarted = new Orchestrator(deps);
    assert.deepEqual(restarted.view().damage, { lost, unkept: true, kept: null });
    const name = `Third ${index}`;
    const { damage } = await restarted.create({ name, charter: "# Third", draft: true });
    const kept = damage?.kept ?? "";
    assert.deepEqual(damage, { lost, unkept: false, kept });
    assert.ok(found.paths().includes(kept));
    assert.equal(readFileSync(kept, "utf8"), text);
  }
});

test("an apps file moved away by hand before it was kept isn't said to be kept", async (t) => {
  const { file, deps } = await savedApps();
  damagedState(t, file);
  writeFileSync(file, "{");
  const restarted = new Orchestrator(deps);
  rmSync(file);
  const { damage } = await restarted.create({ name: "Third", charter: "# Third", draft: true });
  assert.deepEqual(damage, { lost: "all", unkept: false, kept: null });
});
