/**
 * The orchestrator against real git, with a local bare repo in place of GitHub, for what a
 * pretend git can't show: which commits reach the main branch, that answers land in the charter
 * once, and that no checkout is left behind.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { UsageLedger } from "model-backends";
import type { Build } from "../src/autopilot.ts";
import { execText } from "../src/commands.ts";
import type { Exec } from "../src/commands.ts";
import { Engine } from "../src/engine.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import type { App } from "../src/orchestrator.ts";
import { SessionStore } from "../src/sessions.ts";
import { makeBackend, makeConfig, scriptedAdapters } from "./helpers.ts";
import type { Script } from "./helpers.ts";

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "apps-git-")));
const ledgers: UsageLedger[] = [];
after(() => {
  for (const ledger of ledgers) ledger.close();
  rmSync(base, { recursive: true, force: true });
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
  return execFileSync("git", args, { cwd, env, encoding: "utf8" });
}

const ACCEPTANCE = "node --test acceptance/";

test("against real git, only main's own commits and your answers reach main, once, and no checkout is left", async () => {
  const remote = path.join(base, "remote.git");
  mkdirSync(remote);
  git(remote, "init", "--quiet", "--bare", "-b", "main");
  const apps = path.join(base, "apps");
  mkdirSync(apps);

  // GitHub, played by the bare repo; issues kept in memory.
  const issues = new Map<number, string>();
  const gh: Exec = async (_file, args, { cwd, input }) => {
    const [first, second] = args;
    if (first === "repo" && second === "create") {
      git(cwd, "remote", "add", "origin", remote);
      git(cwd, "push", "--quiet", "-u", "origin", "HEAD");
      return "";
    }
    if (first === "repo" && second === "view") {
      return JSON.stringify({
        nameWithOwner: "me/trip-planner",
        url: "https://github.com/me/trip-planner",
        defaultBranchRef: { name: "main" },
      });
    }
    if (first === "issue" && second === "create") {
      issues.set(issues.size + 1, input ?? "");
      return `https://github.com/me/trip-planner/issues/${issues.size}\n`;
    }
    if (first === "issue" && second === "view") {
      return JSON.stringify({ body: issues.get(Number(args[2])) ?? "", state: "OPEN" });
    }
    return "";
  };
  const exec: Exec = (file, args, options) =>
    file === "git" ? execText(file, args, { ...options, env }) : gh(file, args, options);

  // The setup agent writes a skeleton with an acceptance test and the app file.
  const script: Script = async function* (input) {
    const text = input.messages.at(-1)?.content ?? "";
    let reply = "";
    if (text.startsWith("Set up this repo") && input.folder) {
      mkdirSync(path.join(input.folder, "acceptance"), { recursive: true });
      writeFileSync(path.join(input.folder, "acceptance", "stops.test.js"), "// a stop\n");
      mkdirSync(path.join(input.folder, ".switchboard"), { recursive: true });
      writeFileSync(
        path.join(input.folder, ".switchboard", "app.json"),
        JSON.stringify({ checks: [], acceptance: ACCEPTANCE }),
      );
      reply = "Set up.";
    } else if (text.startsWith("You are planning")) {
      reply = JSON.stringify({
        title: "Add stops",
        goal: "Stops exist.",
        questions: ["Which currency?"],
      });
    } else if (text.startsWith("Judge whether an app")) {
      reply = "VERDICT: DONE";
    }
    yield { type: "text", text: reply };
  };
  const { adapters } = scriptedAdapters({ builder: script });
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "builder", adapter: "claude-cli", model: "claude-x" })]),
    ledger,
    adapters,
    env: {},
    hasCommand: () => true,
  });
  const worktrees = path.join(base, "worktrees");
  const file = path.join(base, "apps.json");
  let checks = 0;
  const deps = {
    config: { folder: apps, private: true, maxGoals: 40, goalTries: 3, planAhead: 0 },
    engine,
    sessions: new SessionStore(engine, null),
    autopilot: {
      reviewByCopilot: async () => ({ comments: [], note: "Copilot wasn't asked." }),
      // The build "merges" a commit into main, while you look at a branch in the app's checkout
      // and answer the planner's question.
      buildIssue: async () => {
        const clone = path.join(base, "clone");
        git(base, "clone", "--quiet", remote, clone);
        writeFileSync(path.join(clone, "stops.js"), "export const stops = [];\n");
        git(clone, "add", "stops.js");
        git(clone, "commit", "--quiet", "-m", "Add stops (#1)");
        git(clone, "push", "--quiet", "origin", "main");
        const folder = path.join(apps, "trip-planner");
        git(folder, "checkout", "--quiet", "-b", "looking-around");
        writeFileSync(path.join(folder, "scratch.txt"), "mine\n");
        git(folder, "add", "scratch.txt");
        git(folder, "commit", "--quiet", "-m", "Local only");
        const app = orchestrator.view().apps[0] as App;
        orchestrator.answer(app.id, app.questions[0]?.id, "Euros.");
        return { state: "merged", note: "", handback: null } as unknown as Build;
      },
    },
    exec,
    runCheck: async (command: string) => {
      checks += command === ACCEPTANCE ? 1 : 0;
      return checks === 1
        ? { ok: false, code: 1, output: "1 failing" }
        : { ok: true, code: 0, output: "1 passing" };
    },
    file,
    worktrees,
    env,
  };
  const orchestrator = new Orchestrator(deps);
  await orchestrator.create({
    name: "Trip planner",
    charter: "A trip planner.\n\n## Done when\n- Stops.",
  });
  await orchestrator.idle();
  const app = orchestrator.view().apps[0] as App;
  assert.equal(app.step, "done", app.note);

  const onMain = git(remote, "log", "--format=%s", "main").trim().split("\n");
  assert.deepEqual(onMain, [
    "Add your answers to the charter",
    "Add stops (#1)",
    "Finish the setup",
    "Add the charter",
  ]);
  const charter = git(remote, "show", "main:CHARTER.md");
  assert.equal(charter.match(/\*\*Which currency\?\*\* Euros\./g)?.length, 1);
  // The branch you had checked out, and its commit, stayed yours.
  assert.equal(git(app.folder, "symbolic-ref", "--short", "HEAD").trim(), "looking-around");
  assert.equal(readdirSync(worktrees).length, 0, "no check or charter checkout is left");
  assert.equal(git(app.folder, "worktree", "list").trim().split("\n").length, 1);

  // A restart between pushing an answer and forgetting it doesn't add it twice.
  const saved = JSON.parse(readFileSync(file, "utf8")) as { apps: App[] };
  saved.apps[0]!.decisions = [{ question: "Which currency?", answer: "Euros." }];
  writeFileSync(file, JSON.stringify(saved));
  const restarted = new Orchestrator({ ...deps, file });
  restarted.start();
  await restarted.idle();
  restarted.stop();
  assert.deepEqual(restarted.view().apps[0]?.decisions, []);
  assert.equal(git(remote, "log", "--format=%s", "main").trim().split("\n").length, onMain.length);
});

test("shutting down mid-check leaves no checkout behind", async () => {
  const remote = path.join(base, "remote2.git");
  mkdirSync(remote);
  git(remote, "init", "--quiet", "--bare", "-b", "main");
  const folder = path.join(base, "app2");
  mkdirSync(folder);
  git(folder, "init", "--quiet", "-b", "main");
  writeFileSync(path.join(folder, "CHARTER.md"), "# App\n");
  git(folder, "add", "CHARTER.md");
  git(folder, "commit", "--quiet", "-m", "Add the charter");
  git(folder, "remote", "add", "origin", remote);
  git(folder, "push", "--quiet", "-u", "origin", "main");

  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "only" })]),
    ledger,
    adapters: scriptedAdapters({}).adapters,
    env: {},
    hasCommand: () => true,
  });
  const worktrees = path.join(base, "worktrees2");
  const file = path.join(base, "apps2.json");
  const now = Date.now();
  const app: App = {
    id: "app2",
    name: "App",
    folder,
    repo: "me/app2",
    url: null,
    base: "main",
    step: "check",
    paused: false,
    note: "",
    checks: [],
    acceptance: ACCEPTANCE,
    goals: [],
    maxGoals: 40,
    questions: [],
    decisions: [],
    findings: null,
    failures: 0,
    retryAt: 0,
    sessionId: null,
    createdAt: now,
    updatedAt: now,
  };
  writeFileSync(file, JSON.stringify({ apps: [app] }));
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const orchestrator = new Orchestrator({
    config: { folder: base, private: true, maxGoals: 40, goalTries: 3, planAhead: 0 },
    engine,
    sessions: new SessionStore(engine, null),
    autopilot: {
      buildIssue: async () => null,
      reviewByCopilot: async () => ({ comments: [], note: "Copilot wasn't asked." }),
    },
    exec: (file, args, options) => execText(file, args, { ...options, env }),
    // A check that runs until the dashboard stops it.
    runCheck: (_command, _cwd, signal) =>
      new Promise((resolve) => {
        started();
        signal.addEventListener("abort", () => resolve({ ok: false, code: null, output: "" }));
      }),
    file,
    worktrees,
    env,
  });
  orchestrator.start();
  await running;
  assert.equal(readdirSync(worktrees).length, 1, "the check runs in its own checkout");
  orchestrator.stop();
  await orchestrator.idle();
  assert.deepEqual(readdirSync(worktrees), []);
  assert.equal(git(folder, "worktree", "list").trim().split("\n").length, 1);
  assert.equal(orchestrator.view().apps[0]?.step, "check", "the next start runs it again");
});

test("against real git, an epic in a repo of yours leaves your checkout exactly as it was", async () => {
  const remote = path.join(base, "remote3.git");
  mkdirSync(remote);
  git(remote, "init", "--quiet", "--bare", "-b", "main");
  const folder = path.join(base, "trip-app");
  mkdirSync(folder);
  git(folder, "init", "--quiet", "-b", "main");
  writeFileSync(path.join(folder, "app.js"), "export {};\n");
  writeFileSync(path.join(folder, "CHARTER.md"), "# An earlier epic\n");
  git(folder, "add", "--all");
  git(folder, "commit", "--quiet", "-m", "The app");
  git(folder, "remote", "add", "origin", remote);
  git(folder, "push", "--quiet", "-u", "origin", "main");
  // You're partway through something of your own.
  git(folder, "checkout", "--quiet", "-b", "mine");
  writeFileSync(path.join(folder, "app.js"), "export const mine = true;\n");
  writeFileSync(path.join(folder, "notes.txt"), "mine\n");
  const yours = () => [
    git(folder, "status", "--porcelain", "--branch"),
    git(folder, "rev-parse", "HEAD", "main"),
    git(folder, "branch", "--list"),
    readFileSync(path.join(folder, "app.js"), "utf8"),
  ];
  const before = yours();

  let merged = false;
  const prs: string[] = [];
  const gh: Exec = async (_file, args) => {
    const [first, second] = args;
    if (first === "repo") {
      return JSON.stringify({
        nameWithOwner: "me/trip-app",
        url: "https://github.com/me/trip-app",
        defaultBranchRef: { name: "main" },
      });
    }
    if (first === "pr" && second === "create") {
      const to = args[args.indexOf("--base") + 1] ?? "";
      prs.push(`${args[args.indexOf("--head") + 1]} into ${to}`);
      return `https://github.com/me/trip-app/pull/${prs.length}\n`;
    }
    if (first === "pr" && second === "view") {
      return JSON.stringify({ state: merged ? "MERGED" : "OPEN" });
    }
    if (first === "pr" && second === "merge") {
      const sha = args[args.indexOf("--match-head-commit") + 1] as string;
      assert.equal(git(remote, "rev-parse", "switchboard/share-setup").trim(), sha);
      git(remote, "update-ref", "refs/heads/autopilot-develop", sha);
      merged = true;
    }
    return "";
  };
  const script: Script = async function* (input) {
    const text = input.messages.at(-1)?.content ?? "";
    let reply = "VERDICT: DONE";
    if (text.startsWith("Set up this repo") && input.folder) {
      mkdirSync(path.join(input.folder, "acceptance"));
      writeFileSync(path.join(input.folder, "acceptance", "share.test.js"), "// share\n");
      mkdirSync(path.join(input.folder, ".switchboard"));
      writeFileSync(
        path.join(input.folder, ".switchboard", "app.json"),
        JSON.stringify({ checks: ["npm test"], acceptance: ACCEPTANCE }),
      );
      reply = "Set up.";
    }
    yield { type: "text", text: reply };
  };
  const { adapters } = scriptedAdapters({ builder: script });
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "builder", adapter: "claude-cli", model: "claude-x" })]),
    ledger,
    adapters,
    env: {},
    hasCommand: () => true,
  });
  const worktrees = path.join(base, "worktrees3");
  const orchestrator = new Orchestrator({
    config: {
      folder: path.join(base, "apps"),
      private: true,
      maxGoals: 40,
      goalTries: 3,
      planAhead: 0,
    },
    engine,
    sessions: new SessionStore(engine, null),
    autopilot: {
      buildIssue: async () => null,
      reviewByCopilot: async () => ({ comments: [], note: "Copilot wasn't asked." }),
    },
    exec: (file, args, options) =>
      file === "git" ? execText(file, args, { ...options, env }) : gh(file, args, options),
    // A check that leaves a file behind, which isn't part of the setup.
    runCheck: async (_command, cwd) => {
      writeFileSync(path.join(cwd, "left-behind.log"), "x");
      return { ok: true, code: 0, output: "passing" };
    },
    file: null,
    worktrees,
    env,
  });
  await orchestrator.create({ name: "Share", charter: "Share a trip.", folder });
  await orchestrator.idle();
  const app = orchestrator.view().apps[0] as App;
  assert.equal(app.step, "done", app.note);

  // Your main branch is as it was, and a pull request into it is left for you.
  assert.equal(git(remote, "rev-parse", "main").trim(), git(folder, "rev-parse", "main").trim());
  assert.deepEqual(prs, [
    "switchboard/share-setup into autopilot-develop",
    "autopilot-develop into main",
  ]);
  assert.equal(app.finalPr, "https://github.com/me/trip-app/pull/2");

  assert.deepEqual(git(remote, "log", "--format=%s", "autopilot-develop").trim().split("\n"), [
    "Finish the setup",
    "Add the charter for Share",
    "The app",
  ]);
  const develop = "autopilot-develop";
  assert.deepEqual(git(remote, "ls-tree", "-r", "--name-only", develop).trim().split("\n").sort(), [
    ".switchboard/app.json",
    "CHARTER.md",
    "acceptance/share.test.js",
    "app.js",
  ]);
  assert.equal(git(remote, "show", `${develop}:CHARTER.md`), "# Share\n\nShare a trip.\n");
  assert.deepEqual(yours(), before);
  assert.deepEqual(readdirSync(worktrees), []);
  assert.equal(git(folder, "worktree", "list").trim().split("\n").length, 1);
});

const APP_CODE = "export const stops = [];\n";
const WRONG_TEST = "// matches the host too\n";
const RIGHT_TEST = "// matches only the path\n";

/**
 * An app of its own whose build said a locked test is wrong. `turns` is what the agent that checks
 * the test does on each of its turns, in its checkout, and what it replies. `changes` make it an
 * app at another point, such as one not set up yet.
 */
function lockedRepair(
  name: string,
  turns: ((folder: string, prompt: string) => string)[],
  changes: Partial<App> = {},
) {
  const remote = path.join(base, `${name}.git`);
  mkdirSync(remote);
  git(remote, "init", "--quiet", "--bare", "-b", "main");
  const folder = path.join(base, name);
  mkdirSync(path.join(folder, "acceptance"), { recursive: true });
  mkdirSync(path.join(folder, ".switchboard"));
  git(folder, "init", "--quiet", "-b", "main");
  writeFileSync(path.join(folder, "CHARTER.md"), "# App\n");
  writeFileSync(path.join(folder, "app.js"), APP_CODE);
  writeFileSync(path.join(folder, "acceptance", "stops.test.js"), WRONG_TEST);
  writeFileSync(
    path.join(folder, ".switchboard", "app.json"),
    JSON.stringify({ checks: [], acceptance: ACCEPTANCE }),
  );
  git(folder, "add", "--all");
  git(folder, "commit", "--quiet", "-m", "The app");
  git(folder, "remote", "add", "origin", remote);
  git(folder, "push", "--quiet", "-u", "origin", "main");

  const file = path.join(base, `${name}.json`);
  const app: App = {
    id: name,
    name: "App",
    folder,
    repo: `me/${name}`,
    url: null,
    base: "main",
    step: "scaffold",
    paused: false,
    note: "",
    checks: [],
    acceptance: ACCEPTANCE,
    goals: [{ issue: 1, title: "Add stops", url: "", tries: 0, state: "building", repairs: 1 }],
    repairs: [{ issue: 1, report: "acceptance/stops.test.js matches the host" }],
    maxGoals: 40,
    questions: [],
    decisions: [],
    findings: null,
    failures: 0,
    retryAt: 0,
    sessionId: null,
    createdAt: 0,
    updatedAt: 0,
    ...changes,
  };
  writeFileSync(file, JSON.stringify({ apps: [app] }));

  const prompts: string[] = [];
  const script: Script = async function* (input) {
    const text = input.messages.at(-1)?.content ?? "";
    prompts.push(text);
    let reply = JSON.stringify({ question: "What now?" });
    if (/^(Set up this repo|Builds of|The fix changed)/.test(text) && input.folder) {
      reply = turns.shift()?.(input.folder, text) ?? "Done.";
    }
    yield { type: "text", text: reply };
  };
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "builder", adapter: "claude-cli", model: "claude-x" })]),
    ledger,
    adapters: scriptedAdapters({ builder: script }).adapters,
    env: {},
    hasCommand: () => true,
  });
  let built = 0;
  let now = Date.now();
  /**
   * Starts the dashboard an hour on, when a failed step may be tried again, and lets it work.
   * `first` is what you do there before its next step.
   */
  const run = async (first?: (orchestrator: Orchestrator) => Promise<unknown>): Promise<App> => {
    now += 60 * 60_000;
    const orchestrator = new Orchestrator({
      config: { folder: base, private: true, maxGoals: 40, goalTries: 3, planAhead: 0 },
      engine,
      sessions: new SessionStore(engine, null),
      autopilot: {
        buildIssue: async () => {
          built += 1;
          return null;
        },
        reviewByCopilot: async () => ({ comments: [], note: "Copilot wasn't asked." }),
      },
      exec: async (command, args, options) => {
        if (command === "git") return execText(command, args, { ...options, env });
        if (args[0] === "repo") return JSON.stringify({ nameWithOwner: `me/${name}` });
        return args[1] === "view" ? JSON.stringify({ body: "Stops exist.", state: "OPEN" }) : "";
      },
      runCheck: async () => ({ ok: false, code: 1, output: "1 failing" }),
      file,
      worktrees: path.join(base, `${name}-worktrees`),
      env,
      now: () => now,
    });
    await first?.(orchestrator);
    orchestrator.start();
    await orchestrator.idle();
    orchestrator.stop();
    return orchestrator.view().apps[0] as App;
  };
  return {
    folder,
    prompts,
    run,
    built: () => built,
    onMain: (name: string) => git(remote, "show", `main:${name}`),
    filesOnMain: () => git(remote, "ls-tree", "-r", "--name-only", "main").trim().split("\n"),
    mainAt: () => git(remote, "rev-parse", "main").trim(),
    /** Someone else's commit reaches the main branch on GitHub. */
    pushFile: (file: string, text: string) => {
      const clone = path.join(base, `${name}-clone`);
      git(base, "clone", "--quiet", remote, clone);
      writeFileSync(path.join(clone, file), text);
      git(clone, "add", file);
      git(clone, "commit", "--quiet", "-m", `Change ${file}`);
      git(clone, "push", "--quiet", "origin", "main");
    },
  };
}

const fixTest = (folder: string) =>
  writeFileSync(path.join(folder, "acceptance", "stops.test.js"), RIGHT_TEST);

test("against real git, a retried fix of the locked tests is sent back for what the last try left", async () => {
  const repair = lockedRepair("locked-retry", [
    (folder) => {
      fixTest(folder);
      writeFileSync(path.join(folder, "app.js"), "export const stops = [1];\n");
      return "Fixed the test, and the app.";
    },
    () => "I'd rather keep the app's change.",
    () => "The test is fixed already.",
    (folder, prompt) => {
      const from = /git checkout (\w+) --/.exec(prompt)?.[1] ?? "";
      git(folder, "checkout", from, "--", "app.js");
      return "Put app.js back.";
    },
  ]);
  const before = repair.mainAt();
  const failed = await repair.run();
  assert.match(failed.note, /changed files outside acceptance\/ and \.switchboard\/: app\.js/);
  assert.equal(repair.mainAt(), before, "nothing is pushed");

  const app = await repair.run();
  assert.deepEqual(
    repair.prompts.slice(0, 4).map((text) => text.split(" ", 3).join(" ")),
    ["Builds of App", "The fix changed", "Builds of App", "The fix changed"],
  );
  assert.equal(repair.onMain("app.js"), APP_CODE);
  assert.equal(repair.onMain("acceptance/stops.test.js"), RIGHT_TEST);
  assert.deepEqual(app.repairs, []);
  assert.ok(repair.built() > 0, "the goal is built again on the first try's fix");
});

test("against real git, a fix of the locked tests that cancels out counts as none", async () => {
  const repair = lockedRepair("locked-cancelled", [
    (folder) => {
      fixTest(folder);
      git(folder, "commit", "--quiet", "--all", "-m", "Change the test");
      git(folder, "revert", "--no-edit", "HEAD");
      return "The test is right after all.";
    },
  ]);
  await repair.run();
  const rewrite = repair.prompts.find((text) => text.startsWith("An AI agent was building"));
  assert.match(rewrite ?? "", /kept them as they are: The test is right after all\./);
  assert.equal(repair.built(), 0);
});

test("against real git, a fix of the locked tests that stops to ask pushes nothing else", async () => {
  const repair = lockedRepair("locked-question", [
    (folder) => {
      fixTest(folder);
      writeFileSync(path.join(folder, "app.js"), "export const stops = [1];\n");
      git(folder, "commit", "--quiet", "--all", "-m", "Change the app too");
      writeFileSync(path.join(folder, "extra.js"), "// extra\n");
      return "CHARTER QUESTION: Does the host count?";
    },
  ]);
  const app = await repair.run();
  assert.equal(app.questions[0]?.text, "Does the host count?");
  assert.equal(repair.onMain("app.js"), APP_CODE);
  assert.equal(repair.onMain("acceptance/stops.test.js"), RIGHT_TEST);
  assert.ok(!repair.filesOnMain().includes("extra.js"));
  // The checkout is what was pushed, so the answer's commit can still be fast-forwarded to.
  assert.equal(git(repair.folder, "rev-parse", "HEAD").trim(), repair.mainAt());
  assert.equal(git(repair.folder, "status", "--porcelain"), "");
});

/** Moves the app's code in with the locked tests, as a commit that git reads as a rename. */
const moveAppIn = (folder: string) => {
  git(folder, "mv", "app.js", "acceptance/app.js");
  git(folder, "commit", "--quiet", "-m", "Move the app in with its tests");
};

test("against real git, a fix of the locked tests that moves a file in with them is sent back", async () => {
  const repair = lockedRepair("locked-moved", [
    (folder) => {
      fixTest(folder);
      moveAppIn(folder);
      return "Fixed the test, and moved the app.";
    },
    (folder) => {
      git(folder, "mv", "acceptance/app.js", "app.js");
      return "Moved app.js back.";
    },
  ]);
  const app = await repair.run();
  assert.match(
    repair.prompts[1] ?? "",
    /^The fix changed files outside acceptance\/ and \.switchboard\/: app\.js\. Fix it/,
  );
  assert.equal(repair.onMain("app.js"), APP_CODE);
  assert.ok(!repair.filesOnMain().includes("acceptance/app.js"));
  assert.equal(repair.onMain("acceptance/stops.test.js"), RIGHT_TEST);
  assert.deepEqual(app.repairs, []);
});

test("against real git, a fix of the locked tests that moves a file and stops to ask leaves it in place", async () => {
  const repair = lockedRepair("locked-moved-question", [
    (folder) => {
      moveAppIn(folder);
      return "CHARTER QUESTION: Does the host count?";
    },
  ]);
  const app = await repair.run();
  assert.equal(app.questions[0]?.text, "Does the host count?");
  assert.equal(repair.onMain("app.js"), APP_CODE);
  assert.equal(git(repair.folder, "status", "--porcelain"), "");
});

/** An app not set up yet, for `lockedRepair`. */
const NEW_APP: Partial<App> = { acceptance: null, goals: [], repairs: [] };

const editCharter = (text: string) => async (orchestrator: Orchestrator) => {
  const { id } = orchestrator.view().apps[0] as App;
  const { charter } = await orchestrator.charter(id);
  await orchestrator.editCharter(id, { charter: text, was: charter });
};

const commitFile = (folder: string, file: string, text: string) => {
  writeFileSync(path.join(folder, file), text);
  git(folder, "add", file);
  git(folder, "commit", "--quiet", "-m", `Change ${file}`);
};

test("against real git, a setup that failed after committing goes on once its charter is edited", async () => {
  const setup = lockedRepair(
    "setup-diverged",
    [
      (folder) => {
        commitFile(folder, "skeleton.js", "// skeleton\n");
        // Work it hadn't committed yet, some of it staged, doesn't hold the next try up either.
        writeFileSync(path.join(folder, "staged.js"), "// staged\n");
        git(folder, "add", "staged.js");
        writeFileSync(path.join(folder, "loose.js"), "// loose\n");
        throw new Error("out of credits");
      },
      (folder) => {
        assert.match(readFileSync(path.join(folder, "CHARTER.md"), "utf8"), /Stops too/);
        assert.equal(readFileSync(path.join(folder, "skeleton.js"), "utf8"), "// skeleton\n");
        return "Set up.";
      },
    ],
    NEW_APP,
  );
  const before = setup.mainAt();
  const failed = await setup.run();
  assert.match(failed.note, /setup .*failed/i);
  assert.equal(setup.mainAt(), before, "nothing is pushed");

  const app = await setup.run(editCharter("# App\n\nStops too.\n"));
  assert.equal(app.acceptance, ACCEPTANCE, app.note);
  assert.equal(setup.onMain("CHARTER.md"), "# App\n\nStops too.\n");
  assert.equal(setup.onMain("skeleton.js"), "// skeleton\n");
  assert.equal(setup.onMain("staged.js"), "// staged\n");
  assert.equal(setup.onMain("loose.js"), "// loose\n");
  assert.equal(git(setup.folder, "rev-parse", "HEAD").trim(), setup.mainAt());
  assert.equal(git(setup.folder, "status", "--porcelain"), "");
});

test("against real git, a setup whose commits conflict with GitHub's says so and leaves its checkout clean", async () => {
  const setup = lockedRepair(
    "setup-conflict",
    [
      (folder) => {
        commitFile(folder, "CHARTER.md", "# The agent's\n");
        throw new Error("out of credits");
      },
      () => "Set up.",
    ],
    NEW_APP,
  );
  await setup.run();
  const local = git(setup.folder, "rev-parse", "HEAD");
  const clean = () => {
    assert.equal(git(setup.folder, "status", "--porcelain"), "");
    assert.equal(git(setup.folder, "rev-parse", "HEAD"), local);
    assert.ok(!existsSync(path.join(setup.folder, ".git", "MERGE_HEAD")));
  };

  const app = await setup.run(editCharter("# Yours\n"));
  assert.match(app.note, /both changed CHARTER\.md/);
  clean();
  assert.equal(setup.onMain("CHARTER.md"), "# Yours\n");
  // Another try finds the same, not a merge left half done.
  assert.match((await setup.run()).note, /both changed CHARTER\.md/);
  clean();
  assert.equal(setup.prompts.length, 1, "no agent runs on a checkout that's behind");

  commitFile(setup.folder, "CHARTER.md", "# Yours\n");
  // That was the third failure in a row, so the app asked before trying again.
  const settled = await setup.run(async (orchestrator) => {
    const { id, questions } = orchestrator.view().apps[0] as App;
    orchestrator.answer(id, questions.at(-1)?.id, "");
  });
  assert.equal(settled.acceptance, ACCEPTANCE, settled.note);
  assert.equal(setup.onMain("CHARTER.md"), "# Yours\n");
});

test("against real git, a setup's new files are committed with status.showUntrackedFiles=no", async () => {
  const setup = lockedRepair(
    "setup-untracked",
    [
      (folder) => {
        writeFileSync(path.join(folder, ".gitignore"), "ignored.js\n");
        writeFileSync(path.join(folder, "loose.js"), "// loose\n");
        writeFileSync(path.join(folder, "ignored.js"), "// ignored\n");
        return "Set up.";
      },
    ],
    { ...NEW_APP, step: "create" },
  );
  git(setup.folder, "config", "status.showUntrackedFiles", "no");
  // As a new app's charter is: in the folder, and not in git yet.
  writeFileSync(path.join(setup.folder, "NEW.md"), "# New\n");

  const app = await setup.run();
  assert.equal(app.acceptance, ACCEPTANCE, app.note);
  assert.equal(setup.onMain("loose.js"), "// loose\n");
  assert.ok(!setup.filesOnMain().includes("ignored.js"));
  assert.deepEqual(git(setup.folder, "log", "--format=%s").trim().split("\n"), [
    "Finish the setup",
    "Add the charter",
    "The app",
  ]);
  assert.equal(git(setup.folder, "show", "--name-only", "--format=", "HEAD~1").trim(), "NEW.md");
});

test("against real git, a merge you're partway through in a setup's checkout is left alone", async () => {
  const setup = lockedRepair("setup-merging", [() => "Set up."], NEW_APP);
  commitFile(setup.folder, "app.js", "// mine\n");
  setup.pushFile("app.js", "// theirs\n");
  git(setup.folder, "fetch", "--quiet", "origin");
  assert.throws(() => git(setup.folder, "merge", "origin/main"));
  writeFileSync(path.join(setup.folder, "app.js"), "// half resolved\n");
  const before = setup.mainAt();

  const app = await setup.run();
  assert.match(app.note, /unfinished merge.*app\.js/);
  assert.equal(readFileSync(path.join(setup.folder, "app.js"), "utf8"), "// half resolved\n");
  assert.match(git(setup.folder, "status", "--porcelain"), /^UU app\.js/m);
  assert.equal(setup.mainAt(), before);
});

/** What a fix of the locked tests that fails leaves: the test fixed, and the app changed too. */
const fixTooMuch = (folder: string): string => {
  fixTest(folder);
  commitFile(folder, "app.js", "export const stops = [1];\n");
  git(folder, "commit", "--quiet", "--all", "--allow-empty", "-m", "Fix the test");
  throw new Error("out of credits");
};

test("against real git, a retried fix merged with newer commits is sent back only for its own changes", async () => {
  const repair = lockedRepair("locked-diverged", [
    fixTooMuch,
    () => "The test is fixed already.",
    (folder, prompt) => {
      const from = /git checkout (\w+) --/.exec(prompt)?.[1] ?? "";
      git(folder, "checkout", from, "--", "app.js");
      return "Put app.js back.";
    },
  ]);
  await repair.run();
  repair.pushFile("newer.js", "// newer\n");

  const app = await repair.run();
  assert.match(repair.prompts[2] ?? "", /^The fix changed files outside [^:]*: app\.js\. Fix it/);
  assert.deepEqual(app.repairs, []);
  assert.equal(repair.onMain("app.js"), APP_CODE);
  assert.equal(repair.onMain("newer.js"), "// newer\n");
  assert.equal(repair.onMain("acceptance/stops.test.js"), RIGHT_TEST);
});

test("against real git, a retried fix merged with newer commits that stops to ask keeps them", async () => {
  const repair = lockedRepair("locked-diverged-question", [
    fixTooMuch,
    () => "CHARTER QUESTION: Does the host count?",
  ]);
  await repair.run();
  repair.pushFile("newer.js", "// newer\n");

  const app = await repair.run();
  assert.equal(app.questions[0]?.text, "Does the host count?");
  assert.equal(repair.onMain("app.js"), APP_CODE);
  assert.equal(repair.onMain("newer.js"), "// newer\n");
  assert.equal(repair.onMain("acceptance/stops.test.js"), RIGHT_TEST);
});
