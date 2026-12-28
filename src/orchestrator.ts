import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { withoutSecrets } from "model-backends";
import type { UsageLedger } from "model-backends";
import { advicePrompt, CHARTER_ADVICE_SCHEMA, NO_HARM, parseAdvice } from "./advice.ts";
import type { QuestionAdvice } from "./advice.ts";
import {
  ASK_EFFORT,
  askModels,
  jsonIn,
  message,
  nullable,
  objectSchema,
  runAgentTurn,
} from "./agents.ts";
import type { Schema } from "./agents.ts";
import type { Alert, Alerts } from "./alerts.ts";
import type { Autopilot, CopilotComment } from "./autopilot.ts";
import {
  cleanDraft,
  copilotFixPrompt,
  goalOf,
  head,
  headingLevels,
  replaceGoal,
  sameFolder,
  slugify,
  taggedReply,
} from "./autopilot.ts";
import { findMainCheckoutRoot } from "./checkout.ts";
import { ExecError } from "./commands.ts";
import type { CheckOutcome, Exec, RunCheck } from "./commands.ts";
import type { Engine } from "./engine.ts";
import { firstExistingFolder, listFolders } from "./folders.ts";
import type { FolderEntry } from "./folders.ts";
import type { SessionStore } from "./sessions.ts";
import { hasAll, isListOf, isRecord, type StateDamage, StateFile } from "./state-file.ts";
import { appJob, appTokens } from "./token-usage.ts";
import type { TokenSummary } from "./token-usage.ts";
import { APP_FILE } from "./trim-checks.ts";
import { GOAL_SIZES } from "./types.ts";
import type { AppsConfig, AutopilotRepo, GoalSize } from "./types.ts";

export { appJob };

type Env = Record<string, string | undefined>;

/**
 * Where an app is in its build: a draft you haven't started, making its repo, setting it up,
 * checking the whole app, picking the next goals, or waiting on the ones it's building. Goals go
 * on being built while the app is checked and more are planned.
 */
export type AppStep = "draft" | "create" | "scaffold" | "check" | "plan" | "build" | "done";

/** The branch an app in a repo of yours is built on, until you merge it. */
const DEVELOP = "autopilot-develop";

const STEP_NAMES: Record<AppStep, string> = {
  draft: "draft",
  create: "repo",
  scaffold: "setup",
  check: "app check",
  plan: "planning",
  build: "build",
  done: "done",
};

/** One goal the orchestrator filed as an issue in the app's repo. */
export interface AppGoal {
  issue: number;
  title: string;
  url: string;
  /** How big its plan or last rewrite said it is, which sets the effort its build starts at. */
  size?: GoalSize;
  /** Builds and rewrites so far, toward the goal tries the config allows. */
  tries: number;
  /** "closed" when its issue was closed without the orchestrator seeing it merge. */
  state: "building" | "merged" | "closed";
  /** Its last build's session and pull request: autopilot's own list forgets old builds. */
  sessionId?: string | null;
  prUrl?: string | null;
  /** Why it came back, until it's rewritten from the charter. */
  handback?: string | null;
  /**
   * Whether you've answered a charter question about it since it came back. It isn't rewritten
   * or built again until you have, since the same charter would give the same goal.
   */
  answered?: boolean;
  /** How many times an agent has checked the locked tests because a build of it said one was wrong. */
  repairs?: number;
  /** Failures in a row to start its build or rewrite it: retried with a wait, then asked about. */
  failures?: number;
  /** When it may next be worked on, after a failure or while builds are full. */
  retryAt?: number;
  /** The files the planner said its build starts from, as its issue lists them. */
  files?: StartFile[];
}

/** A file a goal's build should read or change first, or add where `path` says when it's new. */
export interface StartFile {
  path: string;
  new: boolean;
}

/** A goal planned ahead. It isn't filed as an issue until it starts, so the plan can still change. */
export interface QueuedGoal {
  /** Names it in the needs of goals queued after it, until it's filed. */
  key: string;
  title: string;
  text: string;
  /** What must merge before it starts: `#12` for a filed goal, or the key of one queued before it. */
  needs: string[];
  /** How big the planner said it is, which sets the effort its build starts at. */
  size?: GoalSize;
  /** The files the planner said its build starts from. */
  files?: StartFile[];
}

/**
 * The goals a plan queued after the ones it started, in order. Each starts once what it needs has
 * merged, with no plan in between, until something the plan was made from changes.
 */
export interface GoalQueue {
  goals: QueuedGoal[];
  /** A fingerprint of the charter it was planned from, so an edit plans again. Not the charter. */
  charter: string;
  /** The command the app check failed when it was planned, or null when only the judge found more. */
  failing: string | null;
  /** Why it's planned again before any more of it starts: a goal came back or failed. */
  stale?: string | null;
}

/**
 * Something only you can settle. A charter question's answer is added to the charter; the others
 * only let the app go on.
 */
export interface AppQuestion {
  id: string;
  text: string;
  kind: "charter" | "retry" | "goals";
  /** Whether the app, or the goal it's about, waits for the answer. */
  blocking: boolean;
  /** The goal it's about, whose tries start over once you answer. Other goals go on meanwhile. */
  issue: number | null;
  answered: boolean;
  askedAt: number;
  /** Whether you were sent an alert that it holds the app or its goal up. */
  alerted?: boolean;
  /**
   * A charter question laid out as options with a recommendation, once a model has. Null when no
   * model could, so it isn't asked again and you answer in your own words.
   */
  advice?: QuestionAdvice | null;
}

/** What else is wrong with a setup, if anything, with any detail for its agent. */
type SetupVerify = (checks: string[]) => Promise<{ why: string; detail: string } | null>;
/** What the setup agent left in its app file and said, or the question it asks you instead. */
type SetupOutcome = { checks: string[]; acceptance: string; reply: string } | { question: string };

interface SetupPr {
  url: string;
  sha: string;
  revise?: boolean;
  /** Set when it fixes locked tests builds said were wrong: what the agent changed. */
  repair?: string;
  /**
   * Set while Copilot's review of it isn't over and worked through, so a restart waits for it
   * again before the merge. One saved before this was recorded merges as it is.
   */
  copilot?: boolean;
}

/** A locked test a build says is wrong, waiting for an agent to check it against the charter. */
export interface TestRepair {
  issue: number;
  /** What the build said is wrong. Model output only. */
  report: string;
}

export interface App {
  id: string;
  name: string;
  /** The app repo's main checkout. Builds run in worktrees made from it. */
  folder: string;
  /** `owner/name` on GitHub once the repo exists. */
  repo: string | null;
  url: string | null;
  /** The branch builds start from and merge into. */
  base: string;
  /**
   * The main branch of a repo of yours, which only you merge `base` into. Not set until `base` is
   * a branch of the app's own.
   */
  mergeInto?: string | null;
  /** The pull request for you to merge `base` into that with, once the app has been done. */
  finalPr?: string | null;
  /** Whether the repo was yours before: its setup then keeps out of your checkout. */
  existing?: boolean;
  /**
   * A charter that isn't in the repo yet: a draft's, one for a repo of yours, or your edit of one.
   * Kept here only until it's pushed, like answers.
   */
  charter?: string | null;
  /** A fingerprint of the charter in the repo that your waiting edit was made from. */
  editedFrom?: string | null;
  /** Whether a model is writing a draft's charter. */
  writing?: boolean;
  /** Whether you edited the charter after the acceptance tests were written from it. */
  revise?: boolean;
  /**
   * Locked tests builds say are wrong. Once the goals at work are over, an agent checks them
   * against the charter and fixes the ones that are, and the goals they held go on.
   */
  repairs?: TestRepair[];
  /**
   * The pull request that sets up a repo of yours, once it's open, the commit it was made at, and
   * whether it brings the tests in line with a charter you edited.
   */
  setupPr?: SetupPr | null;
  step: AppStep;
  paused: boolean;
  /** What is happening now, or why the app waits. */
  note: string;
  /** From the setup's `.switchboard/app.json`: what each build must pass. */
  checks: string[];
  /** The command that runs the app's acceptance tests. */
  acceptance: string | null;
  goals: AppGoal[];
  /** Goals the app may file before it asks you for more. */
  maxGoals: number;
  questions: AppQuestion[];
  /**
   * Your answers still to be written into the charter and pushed. Kept here only until then, like
   * a prompt waiting to be sent.
   */
  decisions: { question: string; answer: string }[];
  /** What the last check of the whole app found, for the next plan. */
  findings: string | null;
  /** The command the last check of the whole app failed, or null when its commands all passed. */
  failing?: string | null;
  /** Goals planned ahead, started as what they need merges. */
  queue?: GoalQueue | null;
  /** Whether a goal merged since the check in progress began, so the app is checked again. */
  again?: boolean;
  /** Failures of the current step in a row: retried with a wait, then asked about. */
  failures: number;
  /** When the step may next run, after a failure or while builds are full. */
  retryAt: number;
  sessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** An app as the dashboard lists it: its charter is asked for on its own. */
export interface AppEntry extends Omit<App, "charter"> {
  /** Whether an edit of the charter waits to be pushed to the repo. */
  charterWaiting: boolean;
  /**
   * The tokens its own calls and its goals' builds reported, from the ledger; null until one of
   * them has been recorded.
   */
  tokens: TokenSummary | null;
}

export interface AppsView {
  folder: string;
  apps: AppEntry[];
  /** What was wrong with the saved apps when the dashboard started, or null. */
  damage: StateDamage | null;
}

/** What you type for an app: as it comes from the dashboard, so nothing is sure of its type. */
export interface AppInput {
  name: unknown;
  charter: unknown;
  /** A repo of yours to build in; none makes a new one. */
  folder?: unknown;
}

function fingerprint(charter: string): string {
  return createHash("sha256").update(charter).digest("hex");
}

export class AppError extends Error {
  readonly status: 400 | 404 | 409 | 502;

  constructor(status: 400 | 404 | 409 | 502, text: string) {
    super(text);
    this.name = "AppError";
    this.status = status;
  }
}

export interface OrchestratorDeps {
  config: AppsConfig;
  engine: Pick<Engine, "route" | "run" | "status">;
  sessions: Pick<SessionStore, "create" | "send" | "follow" | "get" | "hold" | "seal">;
  autopilot: Pick<Autopilot, "buildIssue" | "reviewByCopilot">;
  /** Runs git and gh. */
  exec: Exec;
  /** Takes out the secrets a model may quote, before its reply is shortened, kept or posted. */
  clean?: (text: string) => string;
  runCheck: RunCheck;
  /** Where apps are kept; null keeps them in memory. */
  file: string | null;
  /** Where the throwaway checkouts that check a whole app go. */
  worktrees: string;
  env?: Env;
  now?: () => number;
  /** Where each app's tokens are read from, for the panel. Without it, none are shown. */
  ledger?: Pick<UsageLedger, "jobUsage">;
  /** Tells you when an app can't go on without your answer. Without it, only the panel says so. */
  alerts?: Pick<Alerts, "enabled" | "raise">;
  /** How often waiting apps are looked at again. */
  tickMs?: number;
  /** How long one model may take over a plan, a goal rewrite or a judgement of the app. */
  askMs?: number;
  /** Goals one app may have in progress at once: as many builds as autopilot runs. One if unset. */
  atOnce?: number;
  /**
   * Model Switchboard's own main checkout, which no app is built in: every goal merges, and a
   * merge there could change the rules autopilot runs by.
   */
  ownFolder?: string;
  /** Finds the main checkout of the repo a folder is in. findMainCheckoutRoot if unset. */
  findCheckout?: (folder: string) => Promise<string>;
}

/**
 * What questions an app waits on you for send: how many there are and which issues they hold, but
 * never their text, which a model wrote from your charter.
 */
export function appNeedsYouAlert(
  app: Pick<App, "id" | "repo" | "url">,
  questions: Pick<AppQuestion, "id" | "issue">[],
): { key: string; alert: Alert } {
  const issues = [...new Set(questions.flatMap(({ issue }) => (issue === null ? [] : [issue])))];
  const many = questions.length > 1;
  // A question about the app itself holds all of it, not only some goals.
  const held = questions.some(({ issue }) => issue === null)
    ? "it can't go on"
    : `${issues.map((issue) => `#${issue}`).join(", ")} can't go on`;
  const [only] = issues;
  const link = app.url && issues.length === 1 ? `${app.url}/issues/${only}` : app.url;
  return {
    key: `app:${app.id}:${questions[0]?.id}`,
    alert: {
      title: `${app.repo ?? "An app"} needs you`,
      message: `${many ? `${questions.length} questions wait` : "A question waits"} for your answer, and ${held} until then. Answer in the dashboard's Apps panel.`,
      ...(link ? { link } : {}),
    },
  };
}

/** The folder builds may never change: the acceptance tests the setup wrote from the charter. */
export const LOCKED = "acceptance/";
/** Also locked: the app file, which names the command that runs the acceptance tests. */
const LOCKED_SETUP = ".switchboard/";
const CHARTER = "CHARTER.md";
/** Why no app is built in Model Switchboard's own repo. */
const OWN =
  "Apps can't be built in Model Switchboard's own repo, since a merge there could change the rules autopilot runs by";
const MAX_FAILURES = 3;
const MAX_NAME = 60;
const MAX_CHARTER = 50_000;
const MAX_IDEA = 10_000;
/** The files that say what a repo is, for a charter of work in it, and how much of each is read. */
const REPO_NOTES = ["README.md", "AGENTS.md", "CLAUDE.md"];
const MAX_NOTE = 12_000;
const MAX_FINDINGS = 6_000;
const MAX_FILES = 400;
/** The most files a goal's issue lists for its build to start from. */
const MAX_START_FILES = 8;
/** The title of the pull request that brings a repo's tests in line with an edited charter. */
const reviseTitle = (name: string) => `Bring ${name}'s tests in line`;
/** The title of the pull request that fixes locked tests builds said were wrong. */
const repairTitle = (name: string) => `Fix ${name}'s acceptance tests`;
/**
 * Times one goal's builds may send the locked tests to be checked. After that, its next complaint
 * comes to you, since an agent has already kept the tests twice.
 */
const MAX_REPAIRS = 2;
/** Where an app goes once its repo is set up. */
const SET_UP = { step: "check", failures: 0, note: "Set up. Checking the app" } as const;
/** How long an app waits for a free build slot before trying again. */
const BUSY_WAIT_MS = 2 * 60_000;
/** How often a goal whose build waits for a model to judge it looks again for one. */
const JUDGE_WAIT_MS = 10 * 60_000;

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

/**
 * What git lists with `-z`, which ends each entry with a NUL. Without it, git quotes and escapes
 * names with non-ASCII characters, so they no longer match the files they name.
 */
function gitList(listed: string): string[] {
  return listed.split("\0").filter(Boolean);
}

/** What git lists with `-z`, one entry per line, with a line break in a name escaped. */
function gitLines(listed: string): string[] {
  return gitList(listed).map((entry) => entry.replace(/\p{Cc}/gu, encodeURIComponent));
}

/** The repo's files, one per line, cut to a length a prompt can take. */
function fileList(names: string): string {
  const files = gitLines(names);
  if (!files.length) return "(none yet)";
  const shown = files.slice(0, MAX_FILES).join("\n");
  return files.length > MAX_FILES ? `${shown}\n… and ${files.length - MAX_FILES} more` : shown;
}

/** A goal's files as a line of Markdown: each path in code, with the new ones marked. */
function startLine(files: StartFile[]): string {
  return files.map((file) => `\`${file.path}\`${file.new ? " (new)" : ""}`).join(", ");
}

/** The goals so far, with the files each one in progress starts from, to keep new goals apart. */
function goalLines(goals: AppGoal[]): string {
  if (!goals.length) return "None yet.";
  const states = { merged: "merged", building: "in progress", closed: "closed unmerged" };
  return goals
    .map((goal) => {
      const files =
        isBuilding(goal) && goal.files?.length ? `, starting from ${startLine(goal.files)}` : "";
      return `- #${goal.issue} ${goal.title} (${states[goal.state]})${files}`;
    })
    .join("\n");
}

/** What a throwaway checkout is for. A job has no hyphen, or its folder could pass for another's. */
type ScratchJob = "charter" | "check" | "setup";

/** The folder name of an app's throwaway checkout for a job, made at `now`. */
function scratchName(id: string, job: ScratchJob, now: number): string {
  return `${id}-${job}-${now.toString(36)}`;
}

/**
 * Whether scratchName gave a folder its name, for exactly this app and job. An app's id may end in
 * a job's name, and builds have folders here too, so all that follows the id and the job must be
 * the time: 8 characters or more since 1972.
 */
function isScratchOf(name: string, id: string, job: ScratchJob): boolean {
  const stem = `${id}-${job}-`;
  return name.startsWith(stem) && /^[0-9a-z]{8,}$/.test(name.slice(stem.length));
}

/** How a check failed, in a few words. */
/** The branch an app's setup is pushed to, for its pull request. */
function setupBranch(app: App): string {
  return `switchboard/${app.id}-setup`;
}

function howFailed(command: string, outcome: CheckOutcome): string {
  const how = outcome.code === null ? "didn't finish" : `failed with exit code ${outcome.code}`;
  return `\`${command}\` ${how}`;
}

/** The end of what a check printed, for a model to work from. */
function outputEnd(outcome: CheckOutcome): string {
  return `The end of its output:\n\n${tail(outcome.output.trim(), MAX_FINDINGS)}`;
}

/** What the setup agent asks, when it can't set the repo up without the charter's author. */
export function charterQuestion(reply: string): string | null {
  return taggedReply(reply, "CHARTER QUESTION:");
}

/** What tests need for goals to be built at the same time. */
const SIDE_BY_SIDE =
  "Several builds test their own copies of the repo on this machine at the same time, so a test that needs a port takes a free one, and none shares files or a database outside its copy.";

/** What the agent that sets up a new app's repo is asked to do. */
export function scaffoldPrompt(name: string): string {
  return [
    `Set up this repo for ${name}, the app its ${CHARTER} describes, so that other AI agents can build it one goal at a time with no one watching. You're in the repo's main checkout. It may already be partly set up: finish what's missing.`,
    "",
    "1. Choose the stack the charter asks for, or a plain, widely used one that fits it. Add the project skeleton and a unit test runner.",
    "2. Add AGENTS.md: how to install, run, test, lint and typecheck, with the charter's non-goals and constraints as rules for agents.",
    `3. Write the acceptance tests under ${LOCKED}: executable end-to-end tests of what the charter says done means, all run by one command. They fail until the app is built, which is expected. Later builds can't change them, so test what a user of the app would see, not internal names. ${SIDE_BY_SIDE}`,
    `4. Write ${APP_FILE.replaceAll("\\", "/")} as {"checks": [...], "acceptance": "..."}. "checks" are the commands every build must pass, in order, such as install, unit tests, lint and typecheck, but not the acceptance tests. "acceptance" is the one command that runs the acceptance tests, naming the ${LOCKED} folder itself (such as \`node --test ${LOCKED}\`), not a package script a later build could change.`,
    "5. Make sure the checks pass on the skeleton, and commit in small steps. Don't push.",
    "",
    "Never spend money, create accounts or API keys, deploy or publish anything. If the app can't be set up without a decision only the charter's author can make, reply with only a line that starts CHARTER QUESTION: and asks it. Otherwise reply with a short summary of the setup.",
  ].join("\n");
}

/** What the agent that sets up a repo you already have, for a charter of new work in it, is asked. */
export function existingSetupPrompt(name: string): string {
  return [
    `Set up this repo for ${name}, the work its ${CHARTER} describes, so that other AI agents can build it one goal at a time with no one watching. The repo already holds a working app, and you're in a worktree of the branch this work is built on. Only set it up: don't build anything the charter asks for, and leave the code that's there as it is.`,
    "",
    "1. Read the repo's own instructions (such as AGENTS.md or README.md), its code and its tests. Keep its stack and follow its rules.",
    "2. Add AGENTS.md if there is none: how to install, run, test, lint and typecheck. Add the charter's non-goals and constraints to it as rules for agents, and take nothing out.",
    `3. Write the acceptance tests under ${LOCKED}: executable end-to-end tests of what the charter says done means, all run by one command. They fail until the work is built, which is expected. Later builds can't change them, so test what a user of the app would see, not internal names. Leave any tests already there as they are. Keep the repo's own test command from running them. ${SIDE_BY_SIDE}`,
    `4. Write ${APP_FILE.replaceAll("\\", "/")} as {"checks": [...], "acceptance": "..."}. "checks" are the commands every build must pass, in order: the repo's own, for install, tests, lint and typecheck, but not the acceptance tests. "acceptance" is the one command that runs everything under ${LOCKED}, naming the folder itself (such as \`node --test ${LOCKED}\`), not a package script a later build could change.`,
    "5. Make sure the checks pass, with your new files in place. Commit in small steps on what's checked out. Don't make a branch, push or open a pull request.",
    "",
    "Never spend money, create accounts or API keys, deploy or publish anything. If the repo can't be set up without a decision only the charter's author can make, reply with only a line that starts CHARTER QUESTION: and asks it. Otherwise reply with a short summary of the setup.",
  ].join("\n");
}

/** What the agent is asked when you've edited the charter of an app that is already set up. */
export function reviseSetupPrompt(name: string, existing: boolean): string {
  return [
    `Set up this repo again for ${name}: its author has edited ${CHARTER} since the acceptance tests were written from it, and other AI agents build toward those tests one goal at a time with no one watching. ${existing ? "You're in a worktree of the branch this work is built on." : "You're in the repo's main checkout."} Only bring the setup in line: don't build anything the charter asks for, and leave the app's code as it is.`,
    "",
    `1. Read ${CHARTER}, and how it changed: \`git log -p -- ${CHARTER}\`.`,
    `2. Bring the acceptance tests under ${LOCKED} in line with what the charter says done means now: add tests for what it newly asks, change the ones that test something it changed, and remove only those for what it no longer asks. Leave the rest as they are. New tests fail until the work is built, which is expected. Test what a user of the app would see, not internal names.`,
    `3. If its non-goals or constraints changed, bring the rules AGENTS.md took from them in line.`,
    `4. Keep ${APP_FILE.replaceAll("\\", "/")} as {"checks": [...], "acceptance": "..."}, changing it only if it's wrong now. "acceptance" must name the ${LOCKED} folder itself.`,
    existing
      ? "5. Make sure the checks pass, with your changes in place. Commit in small steps on what's checked out. Don't make a branch, push or open a pull request."
      : "5. Make sure the checks pass, and commit in small steps. Don't push.",
    "",
    "Never spend money, create accounts or API keys, deploy or publish anything. If the change needs a decision only the charter's author can make, reply with only a line that starts CHARTER QUESTION: and asks it. Otherwise reply with a short summary of what you changed.",
  ].join("\n");
}

/** What the agent is asked when builds say that locked acceptance tests are wrong. */
export function repairTestsPrompt(
  name: string,
  existing: boolean,
  reports: { issue: number; title: string; report: string }[],
): string {
  return [
    `Builds of ${name} say that some of its acceptance tests are wrong. The tests are under ${LOCKED}, written from ${CHARTER}, and the AI agents that build it one goal at a time can't change them, so a wrong test holds them up for good. No one is watching. ${existing ? "You're in a worktree of the branch this work is built on." : "You're in the repo's main checkout."} Check each report against the charter and the tests, and fix only the tests that are wrong.`,
    "",
    "What the builds said:",
    "",
    ...reports.map(
      ({ issue, title, report }) => `- #${issue} ${title}: ${report.replace(/\s+/g, " ").trim()}`,
    ),
    "",
    `1. Read ${CHARTER} and the tests the reports name.`,
    `2. A test is wrong when it fails on what the charter asks for or allows however the app is written: a bug in the test itself, a check of something the charter doesn't ask for, or a clash with what the charter says. Fix such a test so it checks what the charter asks, no less. Never loosen a test to let missing or broken behaviour pass. A test that checks what the charter asks is right however hard it is to pass: leave it as it is.`,
    `3. Change only files under ${LOCKED}, and ${APP_FILE.replaceAll("\\", "/")} only if the acceptance command in it is wrong. Leave the app's code, its other tests and AGENTS.md as they are.`,
    `4. Run the acceptance tests you changed to make sure they now fail only where the app is missing or wrong.`,
    existing
      ? "5. Make sure the checks pass, with your changes in place. Commit in small steps on what's checked out. Don't make a branch, push or open a pull request."
      : "5. Make sure the checks pass, and commit in small steps. Don't push.",
    "",
    "Never spend money, create accounts or API keys, deploy or publish anything. If a report needs a decision only the charter's author can make, reply with only a line that starts CHARTER QUESTION: and asks it. Otherwise reply with a short summary: for each report, what you fixed, or why the test is right as it is.",
  ].join("\n");
}

/** The repo-relative files changed between two commits that builds may change: outside the locked paths. */
export function unlockedFiles(nameOnly: string): string[] {
  return nameOnly
    .split(/\0|\r?\n/)
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file && !file.startsWith(LOCKED) && !file.startsWith(LOCKED_SETUP));
}

/** What a model is asked to write a charter from what you say you want. */
export function charterPrompt(input: {
  name: string;
  /** What you asked for: what to build, or what to change in the charter there is. */
  idea: string;
  /** The charter so far, which the idea then changes. */
  charter?: string | null;
  /** What the repo says about itself, for work in one you already have. */
  repo?: string | null;
}): string {
  const { name, idea, charter, repo } = input;
  return [
    `${charter ? "Revise" : "Write"} the charter of ${name}${repo ? ", work to be done in a repo that already holds a working app" : ", an app to be built from scratch"}. AI agents will build it from this charter alone, with no one watching: one writes end-to-end acceptance tests from its "Done when" points, a planner picks the goals to build one at a time, and a model judges the result against it. The author reads and edits your ${charter ? "revision" : "draft"} before anything starts.`,
    "",
    "Write it in Markdown, in these parts:",
    repo
      ? "- First, with no heading: what to add or change, who it's for and what they can do with it once it's done. Don't describe what the app already does."
      : "- First, with no heading: what the app is, who it's for and what they can do with it.",
    '- "## Non-goals": what it must not do or include.',
    `- "## Constraints": the stack, platforms, data and privacy, and anything else that's fixed.${repo ? " Say what works today and must keep working." : ""}`,
    '- "## Done when": what a user can do once it\'s finished, one point each. Make each one something an automated test can show, and cover everything the author asked for.',
    '- "## Open questions": only decisions that change what done means, for the author to settle before starting. Leave it out when there are none.',
    "",
    `Stay with what the author asked for. Where they left something open, choose the plainest option that fits and mark it "(assumed)", so they can see it. Nothing in it may need money spent, an account or API key created, anything deployed or published, or a legal decision. Keep it under 6,000 characters. Reply with only the charter, with no title.`,
    "",
    charter
      ? "What the author wants changed, in their words:"
      : "What the author asked for, in their words:",
    "",
    idea.trim(),
    ...(charter
      ? ["", "The charter so far. Keep what they didn't ask to change:", "", charter.trim()]
      : []),
    ...(repo ? ["", "The repo it's for:", "", repo.trim()] : []),
  ].join("\n");
}

/**
 * The charter in a model's reply, without a code fence around it or a title, or null when it
 * doesn't say what done means.
 */
export function parseCharter(text: string): string | null {
  const fenced = /^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(text.trim())?.[1];
  const charter = (fenced ?? text)
    .trim()
    .replace(/^#[ \t]+[^\n]*\n+/, "")
    .trim();
  const headings = headingLevels(charter.split(/\r?\n/));
  const done = headings.some(({ level, title }) => level > 0 && /^done when:?$/i.test(title));
  return done && charter.length <= MAX_CHARTER ? charter : null;
}

/** Reads the setup's app file: the checks and the acceptance command, or what's wrong with it. */
export function readAppFile(folder: string): { checks: string[]; acceptance: string } | string {
  const file = path.join(folder, APP_FILE);
  if (!existsSync(file)) return "is missing";
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return "isn't valid JSON";
  }
  const { checks, acceptance } = (data ?? {}) as Record<string, unknown>;
  if (
    !Array.isArray(checks) ||
    !checks.every((check) => typeof check === "string" && check.trim())
  ) {
    return 'needs "checks": a list of commands';
  }
  if (typeof acceptance !== "string" || !acceptance.trim()) {
    return 'needs "acceptance": the command that runs the acceptance tests';
  }
  // Builds can't change acceptance/ or this file, but they can change package scripts, so the
  // command must name the locked folder itself.
  if (!acceptance.replaceAll("\\", "/").includes(LOCKED)) {
    return `needs "acceptance" to name the ${LOCKED} folder itself, not a script a build could change`;
  }
  return { checks: checks as string[], acceptance };
}

/** A goal's size in a reply, as plans and rewrites are asked for it. `goalSize` reads it. */
const SIZE_FIELD = '"size": "small" | "medium" | "large"';
/** The same field in their schemas. */
const SIZE_SCHEMA: Schema = { type: "string", enum: [...GOAL_SIZES] };
/** How a model is told to size a goal, when planning or rewriting one. */
const SIZE_GUIDE =
  '- "size": how much work the goal is for the agent that builds it, which sets how hard it thinks: "small" for a change to one or two files with an obvious approach, such as a fix or a small addition; "medium" for a feature across a few files; "large" for work that needs design, such as a new subsystem or a change across many files. Size it by the work, not by how much it matters. A goal sized too small costs a fix round, so size up when unsure.';

/** The size a reply gives a goal, or undefined when it gives none or one that isn't known. */
function goalSize(value: unknown): GoalSize | undefined {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return GOAL_SIZES.find((size) => size === text);
}

/** What the planner is asked: the next goals toward the charter, and any questions for you. */
export function planPrompt(input: {
  name: string;
  charter: string;
  goals: AppGoal[];
  findings: string | null;
  /** The files on the base branch, as git lists them with `-z`. */
  files: string;
  /** Questions already put to the author and not answered yet, so they aren't asked again. */
  waiting?: string[];
  /** Whether the repo held a working app before the charter. */
  existing?: boolean;
  /** How many goals it may pick. */
  room?: number;
  /** How many more it may queue after those; 0 queues none. */
  ahead?: number;
  /** Goals it queued when last asked, which it may keep, reorder or drop. */
  queued?: QueuedGoal[];
  /** Why it's asked again while goals it queued are left. */
  why?: string | null;
}): string {
  const { room = 1, ahead = 0, queued = [] } = input;
  const building = input.goals.some(isBuilding);
  const beside = [
    ...(room > 1 ? ["every other goal you pick"] : []),
    ...(building ? ["every goal in progress"] : []),
  ].join(" and ");
  return [
    `You are planning the build of ${input.name} from its charter. AI agents build it goal by goal: each goal becomes a GitHub issue, an agent works on it in its own branch until the repo's checks pass and a model from another company confirms every point of the goal, and then it merges. Pick the next goal${room > 1 ? `s: up to ${room}, all to be built at the same time` : ""}.`,
    ...(input.existing
      ? [
          "",
          "The repo already held a working app before this charter, which says what to add to it or change. What works today must keep working.",
        ]
      : []),
    "",
    "The charter, in its author's words, with the decisions they've made since:",
    "",
    input.charter.trim(),
    "",
    "Goals so far, oldest first:",
    "",
    goalLines(input.goals),
    "",
    "What the last check of the whole app found:",
    "",
    input.findings?.trim() || "Nothing yet.",
    "",
    ...(input.waiting?.length
      ? [
          "Questions already put to the author, not answered yet. Don't ask them again:",
          "",
          ...input.waiting.map((question) => `- ${question}`),
          "",
        ]
      : []),
    "The files in the repo:",
    "",
    fileList(input.files),
    "",
    `Pick ${room > 1 ? "the goals that move" : "the one goal that moves"} the app furthest toward passing its acceptance tests and meeting its charter, ${room > 1 ? "each " : ""}sized for one pull request a single agent can finish: one feature or fix, never the whole app. Don't repeat a merged goal; build on it. The acceptance tests under ${LOCKED} are locked, so no goal may change them. ${NO_HARM}`,
    "",
    ...(beside
      ? [
          `Each goal you pick is built side by side with ${beside}, by agents that can't see each other's work. So it must be possible in the repo as it is now, needing nothing those goals add, and it shouldn't change the same files as they do: give each goal's "files" and keep the lists apart${building ? ", away from the files the goals in progress start from" : ""}. Leave out work that builds on one of them: you'll be asked again once it merges. ${building ? 'If nothing can be built side by side with them, reply with an empty "goals" list.' : "Pick one goal alone while everything else still depends on it, such as the app's foundations."}`,
          "",
        ]
      : []),
    ...(ahead > 0 ? queueLines(room, ahead, queued, input.why) : []),
    `Reply with only a JSON object: {"goals": [{"title": "...", "goal": "...", ${SIZE_FIELD}, "files": [{"path": "..."}, {"path": "...", "new": true}]}],${ahead > 0 ? ' "queue": [{"title": "...", "goal": "...", "size": "...", "files": [{"path": "..."}], "needs": ["#12", 1]}],' : ""} "questions": ["..."]}, with ${room > 1 ? "the most useful goal first" : "one goal in the list"}.`,
    '- "title": the issue title, in the imperative, under 80 characters.',
    '- "goal": Markdown with one sentence on the end state, then "Done when:" and 2 to 7 points a reviewer can confirm from the diff and the check results, then "Out of scope:".',
    SIZE_GUIDE,
    `- "files": up to ${MAX_START_FILES} paths from the list above that a build of the goal should read or change first, most important first, so it needn't search the repo for them. Name a file the goal should add by the path it should have, with "new": true. It's a starting point for the build, not part of the goal.`,
    ...(ahead > 0
      ? [
          `- "queue": up to ${ahead} goal${ahead > 1 ? "s" : ""} to build next, in order, each with "files" and "needs". Leave it empty when what comes next isn't clear yet.`,
        ]
      : []),
    '- "questions": decisions only the author can make that the charter leaves open, one question each. Leave it empty when there are none.',
    ...(building
      ? []
      : ['Leave "goals" empty only when no useful goal can start until the author answers.']),
  ].join("\n");
}

/**
 * The reply `planPrompt` asks for, as `parsePlan` reads it. It offers only what the prompt does: a
 * queue when goals may be queued, and keeping a queued goal when there are any.
 */
export function planSchema(input: { ahead: number; queued: number }): Schema {
  const text = { type: "string" };
  const needs = {
    type: "array",
    items: {
      type: "string",
      description: "#12 for a goal so far, or 1 for the first goal in this reply",
    },
  };
  const goal = {
    title: text,
    goal: text,
    size: SIZE_SCHEMA,
    files: {
      type: "array",
      items: objectSchema({ path: text, new: { type: "boolean" } }),
    },
  };
  const kept = objectSchema({
    queued: { type: "integer", description: "The number of the queued goal to keep as it is" },
    needs: { ...nullable(needs), description: "Null leaves the needs it has as they are" },
  });
  const list = (added: Schema): Schema => ({
    type: "array",
    items: input.ahead > 0 && input.queued > 0 ? { anyOf: [added, kept] } : added,
  });
  return objectSchema({
    goals: list(objectSchema(goal)),
    ...(input.ahead > 0 && { queue: list(objectSchema({ ...goal, needs })) }),
    questions: { type: "array", items: text },
  });
}

/**
 * A goal the planner picked: its issue title, its text, how big it said it is, and the files its
 * build starts from, when it gave them.
 */
export interface PlannedGoal {
  title: string;
  text: string;
  size?: GoalSize;
  files?: StartFile[];
}

/** What a planned goal needs merged first: a goal so far, one earlier in the reply, or one queued. */
export type PlanNeed = { issue: number } | { goal: number } | { queued: number };

/** A goal in a plan: a new one, or one queued before, by its number in the queue, kept as it is. */
export type PlanGoal = (PlannedGoal | { queued: number }) & { needs?: PlanNeed[] };

export interface Plan {
  /** Each goal, with its size and the files its build starts from when the planner gave them. */
  goals: PlanGoal[];
  /** Goals to build after those, when the planner was asked to queue some. */
  queue?: PlanGoal[];
  questions: string[];
}

/** How the planner is asked to queue goals beyond the ones to start now. */
function queueLines(
  room: number,
  ahead: number,
  queued: QueuedGoal[],
  why: string | null | undefined,
): string[] {
  const label = (need: string) => {
    const at = queued.findIndex((goal) => goal.key === need);
    return at === -1 ? need : `Q${at + 1}`;
  };
  const shown = queued.flatMap((goal, at) => [
    `Q${at + 1}. ${goal.title}${goal.needs.length ? ` (needs ${goal.needs.map(label).join(", ")})` : ""}${goal.files?.length ? `, starting from ${startLine(goal.files)}` : ""}`,
    "",
    goal.text.trim(),
    "",
  ]);
  return [
    `Then queue up to ${ahead} more goal${ahead > 1 ? "s" : ""} to build after ${room > 1 ? "those" : "it"}, in the order to build them, so each starts as soon as what it needs has merged, without planning again. Queue only what the charter and the findings make clear now. A queued goal starts beside whatever else is being built once all its "needs" have merged, so list every goal it builds on or would change the same files as: "#12" for a goal so far, or the number of an earlier goal in your reply, counting the goals to start now from 1 and the queue on from there.`,
    "",
    ...(queued.length
      ? [
          "Goals you queued when last asked, not started yet:",
          "",
          ...shown,
          `${why ? `You're asked again because ${why}. ` : ""}Keep, reorder or drop them: to keep one as it is, put {"queued": 1} in "goals" or "queue" in place of its title and goal, with "needs" if those change. One you leave out is dropped.`,
          "",
        ]
      : []),
  ];
}

/** What a goal of the plan needs: numbers for goals earlier in the reply, `#12`, or `Q1`. */
function parseNeeds(value: unknown): PlanNeed[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry): PlanNeed[] => {
    const text = typeof entry === "number" ? String(entry) : typeof entry === "string" ? entry : "";
    const match = /^\s*(#|Q)?(\d+)\s*$/i.exec(text);
    if (!match) return [];
    const number = Number(match[2]);
    if (!match[1]) return [{ goal: number }];
    return [match[1] === "#" ? { issue: number } : { queued: number }];
  });
}

/** The goals in one list of the planner's reply. */
function planGoals(listed: unknown[]): PlanGoal[] {
  return listed.flatMap((entry): PlanGoal[] => {
    const { title, goal, queued, needs, size, files } = (entry ?? {}) as Record<string, unknown>;
    const parsed = parseNeeds(needs);
    const withNeeds = parsed ? { needs: parsed } : {};
    if (typeof queued === "number" && Number.isInteger(queued) && queued > 0) {
      return [{ queued, ...withNeeds }];
    }
    if (typeof title !== "string" || typeof goal !== "string") return [];
    const picked: PlannedGoal = {
      title: title.replace(/\s+/g, " ").trim().slice(0, 120),
      text: goal.trim(),
    };
    if (!picked.title || !picked.text) return [];
    // A size it doesn't know is left out, and the build sizes the goal itself.
    const sized = goalSize(size);
    if (sized) picked.size = sized;
    const start = plannedFiles(files);
    return [{ ...picked, ...(start.length && { files: start }), ...withNeeds }];
  });
}

/**
 * A path the planner named, as a path in the repo with forward slashes, or null when it isn't one:
 * outside the repo, absolute, or with characters that would break the issue's list.
 */
function repoPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const file = raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(\.\/)+/, "");
  if (!file || file.includes("`") || [...file].some((char) => char < " ")) return null;
  if (/^([a-z]:)?\//i.test(file)) return null;
  return file.split("/").includes("..") ? null : file;
}

/** The files a goal in the planner's reply starts from: repo paths, each once, at most eight. */
function plannedFiles(listed: unknown): StartFile[] {
  if (!Array.isArray(listed)) return [];
  const files: StartFile[] = [];
  for (const entry of listed) {
    const named =
      typeof entry === "string" ? { path: entry } : ((entry ?? {}) as Record<string, unknown>);
    const file = repoPath(named.path);
    if (!file || files.some((seen) => seen.path === file)) continue;
    files.push({ path: file, new: named.new === true });
    if (files.length === MAX_START_FILES) break;
  }
  return files;
}

/**
 * The files a goal's issue lists: those on the base branch, whose files `tree` names as git lists
 * them with `-z`, and new ones a build may add, outside the locked folders. One marked new that is
 * there already is listed as it is.
 */
export function startFiles(files: StartFile[], tree: string): StartFile[] {
  const there = new Set(gitList(tree));
  return files.flatMap((file) => {
    if (there.has(file.path)) return [{ path: file.path, new: false }];
    const locked = [LOCKED, LOCKED_SETUP].some((folder) => file.path.startsWith(folder));
    return file.new && !locked ? [file] : [];
  });
}

/**
 * The planner's reply, or null when it gives neither goals nor a question, unless it says with
 * an empty list that nothing can start yet. A goal on its own, outside a list, counts too.
 */
export function parsePlan(text: string): Plan | null {
  const data = jsonIn(text, "goals", "queue", "questions", "goal", "queued");
  if (!data) return null;
  const questions = Array.isArray(data.questions)
    ? data.questions.filter((entry): entry is string => typeof entry === "string" && !!entry.trim())
    : [];
  const listed: unknown[] = Array.isArray(data.goals) ? data.goals : [data];
  const goals = planGoals(listed);
  const queue = Array.isArray(data.queue) ? planGoals(data.queue) : [];
  const none = Array.isArray(data.goals) && !data.goals.length;
  if (!goals.length && !queue.length && !questions.length && !none) return null;
  return {
    goals,
    ...(queue.length && { queue }),
    questions: questions.map((entry) => entry.trim()),
  };
}

/** What a model is asked when a goal came back: rewrite it from the charter, or ask you. */
export function rewritePrompt(input: {
  charter: string;
  issue: number;
  title: string;
  goal: string;
  reason: string;
}): string {
  return [
    `An AI agent was building a goal for an app from its charter, and the goal came back unfinished. Decide how it goes on.`,
    "",
    "The charter, in its author's words:",
    "",
    input.charter.trim(),
    "",
    `The goal of #${input.issue} ${input.title}:`,
    "",
    input.goal.trim(),
    "",
    `Why it came back: ${input.reason}`,
    "",
    `If the charter settles what's needed, rewrite the goal so a build can meet it: settle what was unclear, narrow it, or drop the points that can't be met in one pull request, which a later goal can take. Keep one sentence on the end state, "Done when:" with 2 to 7 points a reviewer can confirm from the diff and the check results, and "Out of scope:". ${NO_HARM} If only the charter's author can decide, ask them instead.`,
    "",
    `Reply with only a JSON object: {"goal": "...", ${SIZE_FIELD}} or {"question": "..."}. Size the goal as you rewrote it.`,
    SIZE_GUIDE,
  ].join("\n");
}

/**
 * The reply to a rewrite: the new goal, with its size when the model gave one that is known, or a
 * question for you.
 */
export type Rewrite = { goal: string; size?: GoalSize } | { question: string };

/**
 * The reply `rewritePrompt` asks for, as `parseRewrite` reads it. Providers take no union at the
 * top, so what isn't given is null: the question, or the goal and its size.
 */
export const REWRITE_SCHEMA = objectSchema({
  goal: {
    ...nullable({ type: "string" }),
    description: "The rewritten goal, or null to ask the author",
  },
  size: {
    ...nullable(SIZE_SCHEMA),
    description: "How big the rewritten goal is, or null to ask the author",
  },
  question: {
    ...nullable({ type: "string" }),
    description: "The question for the author, or null when the goal is rewritten",
  },
});

/** The rewritten goal, or the question for you, or null when the reply has neither. */
export function parseRewrite(text: string): Rewrite | null {
  const data = jsonIn(text, "goal", "question");
  if (typeof data?.goal === "string" && data.goal.trim()) {
    const size = goalSize(data.size);
    return { goal: data.goal.trim(), ...(size && { size }) };
  }
  if (typeof data?.question === "string" && data.question.trim()) {
    return { question: data.question.trim() };
  }
  return null;
}

/** What a model is asked once the acceptance tests pass: does the app meet its charter? */
export function appCheckPrompt(input: {
  charter: string;
  goals: AppGoal[];
  output: string;
  /** The files in the repo, as git lists them with `-z`. */
  files: string;
}): string {
  return [
    "Judge whether an app meets its charter. Its acceptance tests pass. From the charter, the goals that were built and the files, decide whether anything the charter asks for is still missing or wrong. Ignore polish the charter doesn't ask for.",
    "",
    "Start your answer with one line that is exactly VERDICT: DONE or VERDICT: NOT DONE, then list what's missing, most important first.",
    "",
    "The charter:",
    "",
    input.charter.trim(),
    "",
    "Goals built:",
    "",
    goalLines(input.goals),
    "",
    "The end of the acceptance tests' output:",
    "",
    tail(input.output.trim(), 3_000) || "(no output)",
    "",
    "The files in the repo:",
    "",
    fileList(input.files),
  ].join("\n");
}

const APP_VERDICT = /^[\s>*_#-]*VERDICT\s*:\s*[*_]*\s*(DONE|NOT[\s_-]+DONE)\s*[*_.]*\s*$/i;

/**
 * Whether the judge found the app done, and what it says is missing; null unless its first line
 * is exactly a verdict, so one quoted further down is never the one read.
 */
export function parseAppVerdict(text: string): { done: boolean; findings: string } | null {
  const trimmed = text.trim();
  const lineEnd = trimmed.indexOf("\n");
  const match = APP_VERDICT.exec(lineEnd === -1 ? trimmed : trimmed.slice(0, lineEnd));
  if (!match) return null;
  return {
    done: (match[1] as string).toUpperCase() === "DONE",
    findings: lineEnd === -1 ? "" : trimmed.slice(lineEnd + 1).trim(),
  };
}

/** One answer as the charter records it. */
export function decisionLine({ question, answer }: { question: string; answer: string }): string {
  return `- **${question.replace(/\s+/g, " ").trim()}** ${answer.replace(/\s+/g, " ").trim()}`;
}

/**
 * The charter with your answers added at the end of its Decisions section, before any section
 * that follows it, or under a new Decisions heading at the end when it has none.
 */
export function withDecisions(
  charter: string,
  decisions: { question: string; answer: string }[],
): string {
  const lines = charter.trimEnd().split(/\r?\n/);
  const added = decisions.map(decisionLine);
  // Headings in code fences or HTML comments aren't sections, so they neither start nor end one.
  const headings = headingLevels(lines);
  const start = headings.findIndex(({ level, title }) => level > 0 && /^decisions$/i.test(title));
  if (start === -1) return `${lines.join("\n")}\n\n## Decisions\n\n${added.join("\n")}\n`;
  const level = (headings[start] as { level: number }).level;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const heading = headings[index] as { level: number };
    if (heading.level && heading.level <= level) {
      end = index;
      break;
    }
  }
  const section = lines.slice(start + 1, end);
  while (section.length && !(section.at(-1) as string).trim()) section.pop();
  const rest = lines.slice(end);
  return [
    ...lines.slice(0, start + 1),
    ...(section.length ? section : [""]),
    ...added,
    ...(rest.length ? ["", ...rest] : []),
  ]
    .join("\n")
    .concat("\n");
}

/** Whether a saved entry has what every version kept of an app, so nothing fails on it later. */
function isApp(value: unknown): value is App {
  return (
    isRecord(value) &&
    hasAll(value, "string", ["id", "name", "folder", "base", "note"]) &&
    hasAll(value, "number", ["maxGoals", "failures", "retryAt", "createdAt", "updatedAt"]) &&
    typeof value.paused === "boolean" &&
    typeof value.step === "string" &&
    // "answer" is a step older versions had.
    (Object.hasOwn(STEP_NAMES, value.step) || value.step === "answer") &&
    isListOf(value.checks, (check) => typeof check === "string") &&
    isListOf(
      value.goals,
      (goal) =>
        isRecord(goal) &&
        hasAll(goal, "string", ["title", "url", "state"]) &&
        hasAll(goal, "number", ["issue", "tries"]),
    ) &&
    isListOf(
      value.questions,
      (question) => isRecord(question) && hasAll(question, "string", ["id", "text", "kind"]),
    ) &&
    isListOf(
      value.decisions,
      (decision) => isRecord(decision) && hasAll(decision, "string", ["question", "answer"]),
    ) &&
    isListOf(
      value.repairs ?? [],
      (repair) =>
        isRecord(repair) &&
        hasAll(repair, "number", ["issue"]) &&
        hasAll(repair, "string", ["report"]),
    ) &&
    (value.queue == null ||
      (isRecord(value.queue) &&
        isListOf(
          value.queue.goals,
          (goal) =>
            isRecord(goal) &&
            hasAll(goal, "string", ["key", "title", "text"]) &&
            isListOf(goal.needs, (need) => typeof need === "string"),
        )))
  );
}

/** An app as it was saved, brought up to what this version keeps. */
function restored(app: App): App {
  const { handback, step, ...rest } = app as Omit<App, "step"> & {
    step: AppStep | "answer";
    handback?: string | null;
  };
  // Saved when one goal was built at a time, and the app itself waited for its rewrite.
  const goals = rest.goals.map((goal) =>
    step === "answer" && isBuilding(goal)
      ? { ...goal, handback: handback || "The build didn't say why." }
      : goal,
  );
  // Saved while a goal whose build said a locked test was wrong waited for you to say how it goes
  // on: an agent checks the test instead.
  const repairs = [...(rest.repairs ?? [])];
  const questions = rest.questions.filter((question) => {
    const goal = goals.find((entry) => entry.issue === question.issue);
    const report = goal?.handback;
    if (
      !goal ||
      !report ||
      question.answered ||
      question.kind !== "charter" ||
      !isBuilding(goal) ||
      goal.answered ||
      !question.text.includes(REFINE_ASKED) ||
      !namesLocked(report) ||
      (goal.repairs ?? 0) >= MAX_REPAIRS
    ) {
      return true;
    }
    goal.repairs = (goal.repairs ?? 0) + 1;
    if (!repairs.some((entry) => entry.issue === goal.issue)) {
      repairs.push({ issue: goal.issue, report });
    }
    return false;
  });
  const moved = repairs.length > (rest.repairs ?? []).length;
  return {
    ...rest,
    goals,
    questions,
    repairs,
    ...(moved && { note: REPAIR_WAITS }),
    step: step === "answer" ? "build" : step,
    ...(rest.writing && {
      writing: false,
      note: "The dashboard stopped before the charter was written.",
    }),
  };
}

/**
 * Whether a repo of yours is still built in on its main branch, as before the orchestrator kept to
 * one of its own.
 */
function onMain(app: App): boolean {
  return Boolean(app.existing) && !app.mergeInto && !["draft", "create"].includes(app.step);
}

/** Words of the question a goal that came back to be refined asks you. */
const REFINE_ASKED = "Its build handed the goal back to be refined";
const REPAIR_WAITS =
  "A build says a locked acceptance test is wrong. An agent checks it against the charter once the goals at work are over";

/** Whether text names a path builds can't change. */
function namesLocked(text: string): boolean {
  const slashed = text.replaceAll("\\", "/");
  return slashed.includes(LOCKED) || slashed.includes(LOCKED_SETUP);
}

function isBuilding(goal: AppGoal): boolean {
  return goal.state === "building";
}

/** Goals by issue and title, for a note. */
function named(goals: AppGoal[]): string {
  const names = goals.map((goal) => `#${goal.issue} ${goal.title}`);
  return new Intl.ListFormat("en-GB").format(names);
}

/**
 * Builds apps from a charter you write, with you out of the loop. For each app it makes a repo, or
 * takes one you have, and has an agent set it up with acceptance tests drawn from the charter. Then
 * it repeats: check the whole app, plan the next goals, file them as issues and have autopilot
 * build each to a merged pull request, until the acceptance tests pass and a model judges the
 * charter met. Goals that don't need each other are built at the same time, as far as autopilot's
 * cap allows, and whenever one merges the app is checked and more are planned beside the rest.
 * A goal that comes back is rewritten from the charter. Only what the charter can't settle, and
 * failures it can't get past, come to you, and the app keeps going on other work where it can.
 *
 * Each step is a deterministic piece of work with a model's judgement at a named point, saved
 * after every change, so a restart picks the app up at the same step.
 */
export class Orchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly state: StateFile | null;
  private apps: App[];
  /** Work in progress: each app's step by the app's id, and each goal's by `id#issue`. */
  private readonly running = new Map<string, Promise<void>>();
  /** Apps whose charter is being changed in their repo now. */
  private readonly pushing = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly controller = new AbortController();

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.state = deps.file ? new StateFile(deps.file) : null;
    this.apps = this.load();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private load(): App[] {
    const data = this.state?.read() ?? null;
    if (!this.state || data === null || data === "damaged") return [];
    if (!Array.isArray(data.apps)) {
      this.state.damaged("has a damaged list of apps", "all");
      return [];
    }
    return this.state.entries(data.apps, "app", isApp).map(restored);
  }

  private save(): void {
    try {
      this.state?.write({ apps: this.apps });
    } catch (error) {
      console.error("Could not save apps:", error);
    }
  }

  private update(app: App, changes: Partial<App>): void {
    Object.assign(app, changes, { updatedAt: this.now() });
    this.save();
  }

  private get stopping(): boolean {
    return this.controller.signal.aborted;
  }

  /** Ends a step partway when the dashboard shuts down, before it does anything else. */
  private live(): void {
    if (this.stopping) throw new Error("The dashboard is shutting down");
  }

  /** Goes on with every app where it left off, then looks at waiting apps on an interval. */
  start(): void {
    this.tick();
    this.timer = setInterval(() => this.tick(), this.deps.tickMs ?? 60_000);
    this.timer.unref();
  }

  /** Stops for shutdown: steps in progress end, and the next start runs them again. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.controller.abort();
  }

  /** Resolves once no step is running. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all(this.running.values());
  }

  view(): AppsView {
    const rows = this.deps.ledger?.jobUsage() ?? [];
    const apps = this.apps.map(({ charter, ...app }) => ({
      ...app,
      // Until the repo has a charter, the one kept here isn't an edit of it.
      charterWaiting: !["draft", "create"].includes(app.step) && typeof charter === "string",
      tokens: appTokens(rows, app),
    }));
    return {
      folder: this.deps.config.folder,
      apps: structuredClone(apps),
      damage: this.state?.damage ?? null,
    };
  }

  private find(id: string): App {
    const app = this.apps.find((entry) => entry.id === id);
    if (!app) throw new AppError(404, "No app with that id");
    return app;
  }

  /**
   * The git repos directly inside `roots` that an app can be built in: main checkouts, but not
   * Model Switchboard's own. One an app in the list is built in says so, since another can be
   * drafted for it but not started.
   */
  repos(roots: string[]): (FolderEntry & { usedBy: string | null })[] {
    const { ownFolder } = this.deps;
    return listFolders(roots)
      .filter(
        ({ path: folder }) =>
          // A worktree's .git is a file, and it counts as its main checkout.
          statSync(path.join(folder, ".git"), { throwIfNoEntry: false })?.isDirectory() &&
          !(ownFolder && sameFolder(folder, ownFolder)),
      )
      .map((entry) => ({ ...entry, usedBy: this.builtIn(entry.path)?.name ?? null }));
  }

  /** The app being built in a folder, if any. A draft isn't built anywhere yet. */
  private builtIn(folder: string): App | undefined {
    return this.apps.find((app) => app.step !== "draft" && sameFolder(app.folder, folder));
  }

  /**
   * The main checkout of a repo of yours that an app can be built in. Git may be slow to answer,
   * so this doesn't hold up other requests while it waits.
   */
  private async ownRepo(folder: unknown): Promise<string> {
    const found = firstExistingFolder([folder]);
    if (!found) throw new AppError(400, "Give the full path of a folder that exists");
    const root = await (this.deps.findCheckout ?? findMainCheckoutRoot)(found);
    if (!existsSync(path.join(root, ".git"))) {
      throw new AppError(400, `${found} isn't in a git repo`);
    }
    if (this.deps.ownFolder && sameFolder(root, this.deps.ownFolder)) throw new AppError(400, OWN);
    return root;
  }

  /** An app's name and charter from what you typed, or what's wrong with them. */
  private readInput(input: { name: unknown; charter: unknown }): { name: string; charter: string } {
    const name = typeof input.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
    if (!name || name.length > MAX_NAME) {
      throw new AppError(400, `Give the app a name of 1 to ${MAX_NAME} characters`);
    }
    return { name, charter: this.readCharter(input.charter) };
  }

  private readCharter(input: unknown): string {
    const charter = typeof input === "string" ? input.trim() : "";
    if (charter.length > MAX_CHARTER) {
      throw new AppError(
        400,
        `Keep the charter under ${MAX_CHARTER.toLocaleString("en")} characters`,
      );
    }
    return charter;
  }

  /** The repo of yours that `folder` names, or null for a new one. */
  private async repoFor(folder: unknown): Promise<string | null> {
    return folder === undefined || folder === null ? null : this.ownRepo(folder);
  }

  /**
   * The id and folder of an app with this name, taken by neither another app nor a folder. `repo`
   * is repoFor's answer, worked out first so nothing changes between this check and its use.
   */
  private place(
    name: string,
    repo: string | null,
    self?: App,
  ): Pick<App, "id" | "folder"> & { existing: boolean } {
    const id = slugify(name);
    const existing = repo !== null;
    const where = repo ?? path.join(this.deps.config.folder, id);
    const taken = this.apps.some((app) => app !== self && app.id === id);
    if (taken || (!existing && existsSync(where))) {
      throw new AppError(409, `There is already a folder or app called ${id}`);
    }
    return { id, folder: where, existing };
  }

  /**
   * Starts an app from your charter, or with `draft` only saves it for you to go on with. With
   * `folder`, the app is built in the repo of yours there instead of a new one.
   */
  async create(input: AppInput & { draft?: unknown }): Promise<AppsView> {
    const { name, charter } = this.readInput(input);
    if (!charter && !input.draft) throw new AppError(400, "Write the app's charter");
    const repo = await this.repoFor(input.folder);
    const now = this.now();
    const app: App = {
      ...this.place(name, repo),
      name,
      repo: null,
      url: null,
      base: "main",
      charter,
      setupPr: null,
      step: "draft",
      paused: false,
      note: "",
      checks: [],
      acceptance: null,
      goals: [],
      maxGoals: this.deps.config.maxGoals,
      questions: [],
      decisions: [],
      findings: null,
      failures: 0,
      retryAt: 0,
      sessionId: null,
      createdAt: now,
      updatedAt: now,
    };
    if (!input.draft) this.begin(app, repo);
    this.apps.unshift(app);
    this.save();
    this.tick();
    return this.view();
  }

  /**
   * Takes a draft to its first step, with nothing made until that runs but a new app's folder:
   * one for its repo under the apps folder, with the charter in it.
   */
  private begin(app: App, repo: string | null): void {
    const { charter } = app;
    if (!charter) throw new AppError(400, "Write the app's charter");
    Object.assign(app, this.place(app.name, repo, app));
    const other = this.builtIn(app.folder);
    if (other) {
      throw new AppError(409, `${other.name} is built in that repo: remove it from the list first`);
    }
    // The charter lives in the app's repo, not in the dashboard's files. Your own checkout is left
    // alone, so a charter for it waits here until it's pushed.
    const text = `# ${app.name}\n\n${charter}\n`;
    if (!app.existing) {
      mkdirSync(app.folder, { recursive: true });
      writeFileSync(path.join(app.folder, CHARTER), text);
    }
    Object.assign(app, {
      charter: app.existing ? text : null,
      step: "create",
      note: app.existing ? "Adding the charter to the repo" : "Making the repo",
    });
  }

  private findDraft(id: string): App {
    const app = this.find(id);
    if (app.step !== "draft") throw new AppError(409, `${app.name} has already started`);
    if (app.writing) throw new AppError(409, "A model is still writing the charter");
    return app;
  }

  /**
   * Saves a draft's name, charter and repo. Its id follows its name, so the view comes with the
   * id it has now. `was` is the draft you changed, so what another tab saved since isn't lost.
   */
  async saveDraft(
    id: string,
    input: AppInput & { was?: unknown },
  ): Promise<AppsView & { id: string }> {
    this.findDraft(id);
    const { name, charter } = this.readInput(input);
    const repo = await this.repoFor(input.folder);
    // Found again, since it may have been started or removed while git answered.
    const app = this.findDraft(id);
    const place = this.place(name, repo, app);
    if (!this.unchanged(app, input.was)) {
      throw new AppError(
        409,
        "This draft changed since you opened it, such as in another tab. Your text is still here: copy what you need, then reload the page.",
      );
    }
    this.update(app, { ...place, name, charter, note: "" });
    return { ...this.view(), id: app.id };
  }

  /** Whether a draft is still as it was when you opened it. */
  private unchanged(app: App, was: unknown): boolean {
    const { name, charter, folder } = (was ?? {}) as Partial<AppInput>;
    const samePlace = app.existing
      ? typeof folder === "string" && sameFolder(folder, app.folder)
      : !folder;
    return (
      samePlace && name === app.name && this.readCharter(charter) === (app.charter ?? "").trim()
    );
  }

  /** Starts a draft. */
  async startDraft(id: string): Promise<AppsView> {
    const draft = this.findDraft(id);
    const { existing, folder } = draft;
    // Looked at again, since a draft may have waited a while.
    const repo = await this.repoFor(existing ? folder : null);
    // Found again, since it may have been saved, started or removed while git answered.
    const app = this.findDraft(id);
    if (app !== draft || app.existing !== existing || app.folder !== folder) {
      throw new AppError(409, "This draft changed while it was starting: try again");
    }
    this.begin(app, repo);
    this.update(app, {});
    this.tick();
    return this.view();
  }

  /**
   * Has a model write a draft's charter from what you say you want, or change the one it has. The
   * draft can't be edited until it's done.
   */
  writeCharter(id: string, idea: unknown): AppsView {
    const app = this.findDraft(id);
    const asked = typeof idea === "string" ? idea.trim() : "";
    if (!asked) throw new AppError(400, "Say what you want built");
    if (asked.length > MAX_IDEA) {
      throw new AppError(400, `Keep it under ${MAX_IDEA.toLocaleString("en")} characters`);
    }
    this.update(app, { writing: true, note: "A model is writing the charter" });
    const work = this.draftCharter(app, asked).finally(() => {
      this.running.delete(app.id);
    });
    this.running.set(app.id, work);
    return this.view();
  }

  private async draftCharter(app: App, idea: string): Promise<void> {
    try {
      const repo = app.existing ? await this.repoNotes(app) : null;
      const answer = await askModels(
        this.deps.engine,
        charterPrompt({ name: app.name, idea, charter: app.charter, repo }),
        {
          accept: parseCharter,
          clean: this.deps.clean,
          effort: ASK_EFFORT.youReview,
          noAnswer: "no model wrote a charter that says what done means",
          signal: this.controller.signal,
          live: () => this.live(),
          timeoutMs: this.deps.askMs,
          tag: { job: appJob(app), stage: "charter" },
        },
      );
      this.live();
      if ("why" in answer) throw new Error(answer.why);
      this.update(app, {
        writing: false,
        charter: answer.result,
        note: `${answer.label} wrote the charter. Read it through and change what you like before you start.`,
      });
    } catch (error) {
      if (this.stopping) return;
      this.update(app, {
        writing: false,
        note: `The charter wasn't written: ${message(error)}`,
      });
    }
  }

  /** What a repo of yours says about itself on GitHub: its readme, its rules and its files. */
  private async repoNotes(app: App): Promise<string> {
    const { base } = await this.githubRepo(app.folder);
    if (!this.busyIn(app.folder)) await this.git(["fetch", "origin", "--prune"], app.folder);
    const names = await this.git(
      ["ls-tree", "-r", "-z", "--name-only", `origin/${base}`],
      app.folder,
    );
    const listed = new Set(gitList(names));
    const parts: string[] = [];
    for (const name of REPO_NOTES.filter((entry) => listed.has(entry))) {
      const text = await this.git(["show", `origin/${base}:${name}`], app.folder);
      const cut = text.length > MAX_NOTE ? `${text.slice(0, MAX_NOTE)}…` : text;
      parts.push(`${name}:`, "", cut.trim(), "");
    }
    return [...parts, "Its files:", "", fileList(names)].join("\n");
  }

  /** Whether a step that fetches is running in a folder: two fetches at once can fail. */
  private busyIn(folder: string): boolean {
    return this.apps.some(
      (app) => app.step !== "draft" && this.running.has(app.id) && sameFolder(app.folder, folder),
    );
  }

  /** An app's charter as it will be: your edit of it while that waits, or what's in its repo. */
  async charter(id: string): Promise<{ charter: string; waiting: boolean }> {
    const app = this.find(id);
    if (typeof app.charter === "string") {
      return { charter: app.charter, waiting: app.step !== "draft" };
    }
    try {
      // A new app's isn't on GitHub yet.
      if (app.step === "create") {
        return { charter: readFileSync(path.join(app.folder, CHARTER), "utf8"), waiting: true };
      }
      // Offline, or while a step is at work there, what was last fetched will do.
      if (!this.busyIn(app.folder)) {
        await this.git(["fetch", "origin", "--prune"], app.folder).catch(() => "");
      }
      return { charter: await this.charterText(app), waiting: false };
    } catch (error) {
      throw new AppError(502, `Couldn't read the charter: ${message(error)}`);
    }
  }

  /**
   * Takes your edit of a started app's charter. It's pushed before the app's next step, and once
   * the goal in progress is over an agent brings the acceptance tests in line with it. `was` is
   * the charter you edited, so an answer or an edit on GitHub since then isn't lost.
   */
  async editCharter(id: string, input: { charter: unknown; was: unknown }): Promise<AppsView> {
    const text = this.readCharter(input.charter);
    if (!text) throw new AppError(400, "Write the app's charter");
    if (this.find(id).step === "draft") throw new AppError(409, "Save the draft instead");
    const { charter } = await this.charter(id);
    const app = this.find(id);
    // What's being pushed isn't in the charter just read, so an edit of that one would undo it.
    if (this.pushing.has(app.id)) {
      throw new AppError(409, "The charter is being changed in the repo. Save again in a moment.");
    }
    if (charter !== input.was) {
      throw new AppError(
        409,
        "The charter changed while you were editing it, such as from an answer you gave. Your text is still here: copy what you need, then cancel and edit it as it is now.",
      );
    }
    const edited = `${text}\n`;
    if (edited.trim() === charter.trim()) return this.view();
    if (app.step !== "create") {
      // A second edit while the first waits is still of the charter the first was made from.
      const editedFrom = typeof app.charter === "string" ? app.editedFrom : fingerprint(charter);
      this.update(app, { charter: edited, editedFrom });
    } else if (this.running.has(app.id)) {
      throw new AppError(409, "The charter is being added to the repo. Save again in a moment.");
    } else if (app.existing) {
      this.update(app, { charter: edited });
    } else {
      writeFileSync(path.join(app.folder, CHARTER), edited);
    }
    this.tick();
    return this.view();
  }

  /**
   * Takes your answer to a question. A charter question's answer is added to the charter before
   * the app's next step; a goal's tries start over; and the app goes on once nothing blocks it.
   */
  answer(id: string, questionId: unknown, text: unknown): AppsView {
    const app = this.find(id);
    const question = app.questions.find((entry) => entry.id === questionId);
    if (!question) throw new AppError(404, "No question with that id");
    if (question.answered) throw new AppError(409, "That question is already answered");
    const answer = typeof text === "string" ? text.trim() : "";
    if (question.kind === "charter" && !answer) throw new AppError(400, "Write an answer");
    question.answered = true;
    if (question.kind === "charter") {
      // The charter is pushed as it is.
      app.decisions.push({ question: this.clean(question.text), answer: this.clean(answer) });
    }
    if (question.kind === "goals") app.maxGoals += this.deps.config.maxGoals;
    const goal = app.goals.find((entry) => entry.issue === question.issue);
    if (goal) Object.assign(goal, { tries: 0, failures: 0, retryAt: 0 });
    // Only an answer that goes into the charter gives a rewrite something new to go on.
    if (goal?.handback && question.kind === "charter") goal.answered = true;
    // An answer the app was waiting on lets it go on now; any other leaves its waits as they are.
    if (question.blocking) this.update(app, { failures: 0, retryAt: 0 });
    else this.save();
    this.tick();
    return this.view();
  }

  /**
   * Forgets an app, such as one you'd rather finish yourself. Its folder and its GitHub repo are
   * kept. Not while a step is running: pause it first.
   */
  remove(id: string): AppsView {
    const app = this.find(id);
    if (app.writing) throw new AppError(409, "A model is still writing the charter");
    if (this.running.has(app.id) || this.atWork(app)) {
      throw new AppError(409, "A step is running: pause the app and remove it once it stops");
    }
    this.apps = this.apps.filter((entry) => entry !== app);
    this.save();
    // A setup a restart cut short would otherwise hold the app's folder for good.
    if (app.sessionId) {
      this.deps.sessions.seal(
        app.sessionId,
        `${app.name} is off the list, so its setup session is read-only.`,
      );
    }
    return this.view();
  }

  /** Whether an app still has this session to seal: its setup's, such as one a restart cut short. */
  holds(sessionId: string): boolean {
    return this.apps.some((app) => app.sessionId === sessionId && app.step === "scaffold");
  }

  /** Pausing lets the step in progress finish, and starts no other. */
  setPaused(id: string, paused: boolean): AppsView {
    this.update(this.find(id), { paused });
    if (!paused) this.tick();
    return this.view();
  }

  /** Checks a finished app again, such as after you changed its charter on GitHub. */
  recheck(id: string): AppsView {
    const app = this.find(id);
    if (app.step !== "done") throw new AppError(409, "Only a finished app can be checked again");
    this.update(app, { step: "check", note: "Checking the app again", retryAt: 0 });
    this.tick();
    return this.view();
  }

  /** Whether a question the app can't go on without is still open. One goal's holds only that goal. */
  private blocked(app: App): boolean {
    return this.waitsFor(app, null);
  }

  /** Whether a goal, or the app itself, waits for your answer to a question. */
  private waitsFor(app: App, goal: AppGoal | null): boolean {
    return app.questions.some(
      (question) =>
        question.blocking && !question.answered && question.issue === (goal?.issue ?? null),
    );
  }

  private goalKey(app: App, goal: AppGoal): string {
    return `${app.id}#${goal.issue}`;
  }

  /** Whether any of an app's goals is being worked on now. */
  private atWork(app: App): boolean {
    return app.goals.some((goal) => this.running.has(this.goalKey(app, goal)));
  }

  /** Whether an app's next step may run now. Its goals may be at work at the same time. */
  private due(app: App): boolean {
    if (app.paused || app.step === "draft" || this.running.has(app.id)) return false;
    if (this.blocked(app) || app.retryAt > this.now()) return false;
    const edited = typeof app.charter === "string";
    // A finished app still writes in answers you gave, or an edit you made, after it was done.
    if (app.step === "done") return edited || app.decisions.length > 0;
    const repairing = Boolean(app.repairs?.length);
    // An edit, and the acceptance tests that follow it, wait for the goals at work to be over.
    if (this.atWork(app) && (edited || app.revise || repairing)) return false;
    return app.step !== "build" || edited || app.decisions.length > 0 || repairing || onMain(app);
  }

  /** The goals that may be worked on now, beside the ones that are. */
  private startable(app: App): AppGoal[] {
    if (app.paused || this.blocked(app)) return [];
    // Its own branch comes first, so that none of it goes into yours.
    if (onMain(app)) return [];
    // What you've written goes into the charter first, and tests a build said were wrong are fixed.
    if (typeof app.charter === "string" || app.decisions.length) return [];
    if (app.repairs?.length) return [];
    const open = app.step === "build" || (["check", "plan"].includes(app.step) && !app.revise);
    if (!open) return [];
    return app.goals.filter(
      (goal) =>
        isBuilding(goal) &&
        !this.running.has(this.goalKey(app, goal)) &&
        !this.waitsFor(app, goal) &&
        (goal.retryAt ?? 0) <= this.now(),
    );
  }

  /** Looks at every app now rather than on the next interval, such as once a wait is over. */
  wake(): void {
    this.tick();
  }

  /** Runs the next step of every app that can go on now, and every goal that can. */
  private tick(): void {
    if (this.stopping) return;
    for (const app of this.apps) {
      if (this.due(app)) this.track(app.id, this.advance(app));
      for (const goal of this.startable(app)) {
        this.track(this.goalKey(app, goal), this.advanceGoal(app, goal));
      }
      for (const question of app.questions) {
        const key = `advice:${question.id}`;
        const lays = question.kind === "charter" && !question.answered;
        if (lays && question.advice === undefined && !this.running.has(key)) {
          this.track(key, this.advise(app, question));
        }
      }
      this.alertWaiting(app);
    }
  }

  /**
   * Alerts you, once, to the questions an app or its goals can't go on without. Questions asked
   * together make one alert, and ones asked while alerts were off are sent once they're on.
   */
  private alertWaiting(app: App): void {
    const { alerts } = this.deps;
    if (!alerts?.enabled || app.paused) return;
    const waiting = app.questions.filter(
      (question) => question.blocking && !question.answered && !question.alerted,
    );
    if (!waiting.length) return;
    for (const question of waiting) question.alerted = true;
    this.save();
    const { key, alert } = appNeedsYouAlert(app, waiting);
    // A channel that is down holds nothing up: the alert is kept and tried again.
    void alerts.raise(key, alert).catch((error: unknown) => {
      console.error("Could not send the app alert:", message(error));
    });
  }

  /**
   * Has a model lay a question for you out as options, with the one that best fits the charter
   * recommended, so you see what you're deciding. It runs beside the app's steps and holds none of
   * them up: you can answer in your own words before it's done.
   */
  private async advise(app: App, question: AppQuestion): Promise<void> {
    try {
      let charter: string;
      try {
        charter = await this.charterText(app);
      } catch {
        // A charter that isn't in the repo yet, such as a repo of yours before its setup.
        charter = app.charter ?? "";
      }
      const fresh = app.decisions.filter((decision) => !charter.includes(decisionLine(decision)));
      if (fresh.length) charter = withDecisions(charter, fresh);
      const goal = app.goals.find((entry) => entry.issue === question.issue);
      const answer = await askModels(
        this.deps.engine,
        advicePrompt({
          name: app.name,
          charter,
          question: question.text,
          ...(goal && {
            goal: { issue: goal.issue, title: goal.title, handback: goal.handback ?? null },
          }),
        }),
        {
          accept: parseAdvice,
          clean: this.deps.clean,
          effort: ASK_EFFORT.youReview,
          replySchema: CHARTER_ADVICE_SCHEMA,
          noAnswer: "no model laid out options",
          signal: this.controller.signal,
          live: () => this.live(),
          timeoutMs: this.deps.askMs,
          tag: { job: appJob(app), stage: "advice" },
        },
      );
      this.live();
      question.advice = "why" in answer ? null : { ...answer.result, by: answer.label };
    } catch {
      // Shutting down leaves it to ask again at the next start; anything else isn't retried.
      if (this.stopping) return;
      question.advice = null;
    }
    const waiting = `Waiting for you: ${question.text}`;
    if (question.advice && app.note === waiting && !question.answered) {
      this.update(app, { note: `Waiting for you: ${question.advice.decision}` });
    } else {
      this.save();
    }
  }

  /** Keeps work in progress until it's over, then goes straight on to what it lets start. */
  private track(key: string, work: Promise<void>): void {
    const tracked = work.finally(() => {
      this.running.delete(key);
      this.tick();
    });
    this.running.set(key, tracked);
  }

  private async advance(app: App): Promise<void> {
    try {
      await this.ownBranch(app);
      const changed = app.step !== "create" && (await this.syncCharter(app));
      this.live();
      // Your edit may need you to look at the charter first.
      if (this.blocked(app)) return;
      if (app.revise && ["check", "plan", "done"].includes(app.step)) {
        // It's taken up once the goals at work are over.
        if (this.atWork(app)) return;
        // Builds can't change the acceptance tests, so ones for the old charter would never pass.
        this.update(app, {
          step: "scaffold",
          setupPr: null,
          failures: 0,
          note: "The charter changed. An agent is bringing the acceptance tests in line with it",
        });
      }
      if (app.repairs?.length && ["check", "plan", "build"].includes(app.step)) {
        if (this.atWork(app)) return;
        // Builds can't change the acceptance tests, so a wrong one would hold its goal for good.
        this.update(app, {
          step: "scaffold",
          setupPr: null,
          failures: 0,
          note: "A build says a locked acceptance test is wrong. An agent is checking it against the charter",
        });
      }
      if (app.step === "done") {
        // Your answer changed the charter, so whether the app meets it is checked again.
        if (changed) {
          this.update(app, {
            step: "check",
            note: "Your answer is in the charter. Checking the app again",
          });
        }
        return;
      }
      if (app.step === "create") await (app.existing ? this.adoptRepo(app) : this.createRepo(app));
      else if (app.step === "scaffold") await this.scaffold(app);
      else if (app.step === "check") await this.check(app);
      else if (app.step === "plan") await this.plan(app);
    } catch (error) {
      this.failed(app, `The ${STEP_NAMES[app.step]} step failed: ${message(error)}`);
    }
  }

  /** Builds a goal, or rewrites one that came back. */
  private async advanceGoal(app: App, goal: AppGoal): Promise<void> {
    try {
      if (goal.handback) await this.rewrite(app, goal);
      else await this.build(app, goal);
      if (goal.failures) goal.failures = 0;
      this.save();
    } catch (error) {
      const step = goal.handback ? "goal rewrite" : "build";
      this.failed(app, `The ${step} step of #${goal.issue} failed: ${message(error)}`, goal);
    }
  }

  /** Has an app's step, or one goal's, tried again after a wait, or asks you once it keeps failing. */
  private failed(app: App, why: string, goal: AppGoal | null = null): void {
    if (this.stopping) return;
    const failing: { failures?: number; retryAt?: number } = goal ?? app;
    const failures = (failing.failures ?? 0) + 1;
    if (failures < MAX_FAILURES) {
      const wait = 2 ** failures;
      failing.failures = failures;
      failing.retryAt = this.now() + wait * 60_000;
      this.update(app, { note: `${why}. Trying again in ${wait} minutes.` });
      return;
    }
    failing.failures = 0;
    if (goal) this.unsettle(app, `#${goal.issue} ${goal.title} failed`);
    this.ask(app, `${why}, ${failures} times in a row. Answer to try again.`, {
      kind: "retry",
      blocking: true,
      ...(goal && { issue: goal.issue }),
    });
  }

  /** Notes what a goal is at, unless the app is also being checked or planned, and says that. */
  private say(app: App, note: string): void {
    this.update(app, app.step === "build" ? { note } : {});
  }

  private clean(text: string): string {
    return this.deps.clean?.(text) ?? text;
  }

  private ask(
    app: App,
    text: string,
    options: { kind: AppQuestion["kind"]; blocking: boolean; issue?: number },
  ): void {
    app.questions.push({
      id: randomUUID(),
      text,
      kind: options.kind,
      blocking: options.blocking,
      issue: options.issue ?? null,
      answered: false,
      askedAt: this.now(),
    });
    this.update(app, {
      note: options.blocking ? `Waiting for you: ${text}` : app.note,
    });
  }

  /**
   * The charter as it is on GitHub, on the branch where builds merge and where you may edit it,
   * whatever the app's own checkout has checked out.
   */
  private async charterText(app: App): Promise<string> {
    const on = (branch: string) => this.git(["show", `origin/${branch}:${CHARTER}`], app.folder);
    try {
      return await on(app.base);
    } catch (error) {
      // Merging an app's branch may have deleted it.
      if (!app.finalPr || !app.mergeInto) throw error;
      return on(app.mergeInto);
    }
  }

  /**
   * Keeps what's built in a repo of yours on a branch of its own, so your main branch changes only
   * when you merge the pull request the app ends with. Once you have, what comes next starts over
   * from the main branch as that left it.
   */
  private async ownBranch(app: App): Promise<void> {
    if (onMain(app)) return this.startBranch(app);
    if (!app.finalPr || !app.mergeInto || this.atWork(app)) return;
    if ((await this.prState(app, app.finalPr)) !== "MERGED") return;
    this.update(app, { base: app.mergeInto, mergeInto: null, finalPr: null });
    await this.startBranch(app);
  }

  /** Starts an app's own branch from the main branch as it is on GitHub now. */
  private async startBranch(app: App): Promise<void> {
    await this.git(["fetch", "origin", "--prune"], app.folder);
    const listed = await this.git(
      ["for-each-ref", "--format=%(refname:lstrip=3) %(objectname)", "refs/remotes/origin"],
      app.folder,
    );
    const heads = new Map(
      listed
        .split("\n")
        .filter(Boolean)
        .map((line) => line.trim().split(" ") as [string, string]),
    );
    const main = app.base;
    let branch = DEVELOP;
    // An earlier app's work is left alone. One the same as the main branch has none on it, such
    // as when a restart came between pushing it and saving that.
    for (let n = 2; heads.has(branch) && heads.get(branch) !== heads.get(main); n += 1) {
      branch = `${DEVELOP}-${n}`;
    }
    await this.git(
      ["push", "origin", `refs/remotes/origin/${main}:refs/heads/${branch}`],
      app.folder,
    );
    await this.git(["fetch", "origin", "--prune"], app.folder);
    this.update(app, { base: branch, mergeInto: main, finalPr: null });
  }

  /** What GitHub says a pull request is: OPEN, MERGED or CLOSED. */
  private async prState(app: App, url: string): Promise<string | undefined> {
    const view = await this.gh(["pr", "view", url, "--json", "state"], app.folder);
    return (JSON.parse(view) as { state?: string }).state?.toUpperCase();
  }

  /**
   * Opens the pull request that merges a finished app's branch into your main branch, or updates
   * the open one. Merging it is left to you. Null when there is nothing to merge.
   */
  private async openFinalPr(app: App, verdict: string): Promise<string | null> {
    if (!app.mergeInto) return null;
    const { base, mergeInto: main, repo } = app;
    const ahead = await this.git(
      ["rev-list", "--count", `origin/${main}..origin/${base}`],
      app.folder,
    );
    if (Number(ahead) === 0) return null;
    const merged = app.goals.filter((goal) => goal.state === "merged");
    const body = [
      `${app.name}, built by Model Switchboard from \`${CHARTER}\`. Merging this into \`${main}\` is up to you: none of it goes in until you do.`,
      "",
      `The acceptance tests pass on \`${base}\`, and ${verdict} judged that the app meets its charter. To try it first: \`git fetch\`, then \`git switch ${base}\`.`,
      ...(merged.length ? ["", "What was built:", ""] : []),
      ...merged.map((goal) => `- Closes #${goal.issue}: ${goal.title}`),
      "",
    ].join("\n");
    if (app.finalPr && (await this.prState(app, app.finalPr)) === "OPEN") {
      await this.gh(["pr", "edit", app.finalPr, "--body-file", "-"], app.folder, body);
      return app.finalPr;
    }
    const args = ["--repo", repo ?? "", "--base", main, "--head", base, "--title", app.name];
    return this.createPr(args, app.folder, body);
  }

  /**
   * Fetches from GitHub, then writes your edit of the charter and your answers into it and pushes
   * them, from a throwaway checkout of the branch it's built on, so nothing else in the app's checkout goes
   * with them. An answer already in the charter, such as after a restart mid-push, isn't added
   * twice. An edit of a charter that has changed since waits until you've seen that. Says whether
   * the charter changed.
   */
  private async syncCharter(app: App): Promise<boolean> {
    await this.git(["fetch", "origin", "--prune"], app.folder);
    const edit = app.charter ?? null;
    if (edit === null && !app.decisions.length) return false;
    // Edited since this step began: it waits until the goals at work are over.
    if (edit !== null && this.atWork(app)) return false;
    this.pushing.add(app.id);
    try {
      return await this.pushCharter(app, edit);
    } finally {
      this.pushing.delete(app.id);
    }
  }

  private async pushCharter(app: App, edit: string | null): Promise<boolean> {
    const decisions = [...app.decisions];
    const before = await this.charterText(app);
    let after = edit ?? before;
    const fresh = decisions.filter((decision) => !after.includes(decisionLine(decision)));
    if (fresh.length) after = withDecisions(after, fresh);
    const current = fingerprint(before);
    if (edit !== null && after !== before && app.editedFrom && app.editedFrom !== current) {
      // You're told what it would replace, so once you go on the edit is of that one.
      this.update(app, { editedFrom: current });
      this.ask(
        app,
        `The charter in the repo changed after you started editing it, so your edit hasn't gone in. Read ${CHARTER} on GitHub${app.mergeInto ? `, on the ${app.base} branch,` : ""} and put what you want to keep of it into your edit, then try again. Your edit will replace it.`,
        { kind: "retry", blocking: true },
      );
      return false;
    }
    if (after !== before) {
      const tree = await this.scratchTree(app, "charter");
      try {
        writeFileSync(path.join(tree, CHARTER), after);
        await this.git(["add", CHARTER], tree);
        const what = edit === null ? "Add your answers to the charter" : "Update the charter";
        await this.git(["commit", "-m", what], tree);
        await this.git(["push", "origin", `HEAD:refs/heads/${app.base}`], tree);
      } finally {
        await this.dropTree(app, tree);
      }
      await this.git(["fetch", "origin", "--prune"], app.folder);
    }
    this.update(app, {
      decisions: app.decisions.slice(decisions.length),
      ...(edit === null ? {} : { revise: true }),
      // You may have edited it again meanwhile: that goes in before the next step.
      ...(edit !== null && app.charter === edit ? { charter: null, editedFrom: null } : {}),
    });
    return after !== before;
  }

  /** A detached checkout of the branch the app is built on, under the worktrees folder, for one job. */
  private async scratchTree(app: App, job: ScratchJob): Promise<string> {
    mkdirSync(this.deps.worktrees, { recursive: true });
    // Ones a shutdown left behind go first, node_modules and all.
    for (const entry of readdirSync(this.deps.worktrees)) {
      if (isScratchOf(entry, app.id, job)) {
        await this.dropTree(app, path.join(this.deps.worktrees, entry));
      }
    }
    const tree = path.join(this.deps.worktrees, scratchName(app.id, job, this.now()));
    await this.git(["worktree", "prune"], app.folder);
    await this.git(["worktree", "add", "--detach", tree, `origin/${app.base}`], app.folder);
    return tree;
  }

  /**
   * Removes a scratch checkout, also while shutting down, so none is left on disk. Nothing in it
   * is kept: it was made from the branch on GitHub, and anything worth keeping was pushed.
   */
  private async dropTree(app: App, tree: string): Promise<void> {
    try {
      rmSync(tree, { recursive: true, force: true });
      await this.deps.exec("git", ["worktree", "prune"], { cwd: app.folder, env: this.gitEnv() });
    } catch (error) {
      console.error(`Couldn't remove the checkout ${tree}:`, message(error));
    }
  }

  /** Throws unless the app's checkout has the main branch checked out. */
  private async onBase(app: App): Promise<void> {
    const branch = (await this.git(["symbolic-ref", "--short", "HEAD"], app.folder)).trim();
    if (branch !== app.base) {
      throw new Error(
        `the app's checkout at ${app.folder} has ${branch || "no branch"} checked out, not ${app.base}. Check out ${app.base} there`,
      );
    }
  }

  /** Makes the app's git repo with the charter in it, and its private repo on GitHub. */
  private async createRepo(app: App): Promise<void> {
    const { folder } = app;
    mkdirSync(folder, { recursive: true });
    if (!existsSync(path.join(folder, ".git"))) await this.git(["init", "-b", "main"], folder);
    // Asks for untracked files, so a setting of yours can't hide the charter, which is new.
    const uncommitted = await this.git(
      ["status", "--porcelain", "--untracked-files=normal"],
      folder,
    );
    if (uncommitted.trim()) {
      await this.git(["add", "--all"], folder);
      await this.git(["commit", "-m", "Add the charter"], folder);
    }
    let remote = true;
    try {
      await this.git(["remote", "get-url", "origin"], folder);
    } catch {
      remote = false;
    }
    if (!remote) {
      const visibility = this.deps.config.private ? "--private" : "--public";
      // A repo of yours may already have the name: the next free one is taken instead.
      for (let attempt = 1; ; attempt += 1) {
        const name = attempt === 1 ? app.id : `${app.id}-${attempt}`;
        try {
          await this.gh(
            ["repo", "create", name, visibility, "--source", ".", "--remote", "origin", "--push"],
            folder,
          );
          break;
        } catch (error) {
          if (attempt >= 5 || !/already exists/i.test(message(error))) throw error;
        }
      }
    } else {
      await this.git(["push", "-u", "origin", "HEAD"], folder);
    }
    this.update(app, {
      ...(await this.githubRepo(folder)),
      step: "scaffold",
      failures: 0,
      note: "An agent is setting up the repo and its acceptance tests",
    });
  }

  /** Which GitHub repo a folder is, with its page and main branch. */
  private async githubRepo(folder: string): Promise<Pick<App, "url" | "base"> & { repo: string }> {
    const data = JSON.parse(
      await this.gh(["repo", "view", "--json", "nameWithOwner,url,defaultBranchRef"], folder),
    ) as { nameWithOwner?: string; url?: string; defaultBranchRef?: { name?: string } | null };
    if (!data.nameWithOwner) throw new Error(`gh could not tell which GitHub repo ${folder} is`);
    return {
      repo: data.nameWithOwner,
      url: data.url ?? null,
      base: data.defaultBranchRef?.name || "main",
    };
  }

  private async ownRepoOnGitHub(folder: string): Promise<{ repo: string }> {
    try {
      return await this.githubRepo(folder);
    } catch (error) {
      throw new Error(
        `couldn't tell which GitHub repo Model Switchboard's own is: ${message(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Starts a branch for the app in a repo you already have and pushes your charter to it, from a
   * throwaway checkout, so nothing in yours changes, and nor does your main branch. A charter there
   * from before is replaced, and stays in the history.
   */
  private async adoptRepo(app: App): Promise<void> {
    const github = await this.githubRepo(app.folder);
    const same = (repo: string | null) => repo?.toLowerCase() === github.repo.toLowerCase();
    // Another clone of Model Switchboard is the same repo on GitHub. Not knowing which repo that
    // is doesn't make this one safe, so the step fails and is tried again.
    const { ownFolder } = this.deps;
    if (ownFolder && same((await this.ownRepoOnGitHub(ownFolder)).repo)) throw new Error(OWN);
    // So may another app's folder be. This one is saved before anything else can look.
    const other = this.apps.find(
      (entry) => entry !== app && entry.step !== "draft" && same(entry.repo),
    );
    if (other) {
      throw new Error(
        `${other.name} is built in ${github.repo}, which ${app.folder} is another clone of. Remove it from the list first`,
      );
    }
    const { base, ...known } = github;
    this.update(app, known);
    if (!app.mergeInto) {
      this.update(app, { base });
      await this.startBranch(app);
    }
    if (app.charter) {
      await this.git(["fetch", "origin", "--prune"], app.folder);
      const tree = await this.scratchTree(app, "charter");
      try {
        writeFileSync(path.join(tree, CHARTER), app.charter);
        await this.git(["add", CHARTER], tree);
        // Already there when a restart came between pushing it and saving that.
        if ((await this.git(["status", "--porcelain"], tree)).trim()) {
          await this.git(["commit", "-m", `Add the charter for ${app.name}`], tree);
          await this.git(["push", "origin", `HEAD:refs/heads/${app.base}`], tree);
        }
      } finally {
        await this.dropTree(app, tree);
      }
    }
    this.update(app, {
      charter: null,
      step: "scaffold",
      failures: 0,
      note: "An agent is setting up the repo for the charter, with acceptance tests",
    });
  }

  /**
   * Has an agent set up a new app's repo from the charter: the stack, AGENTS.md, acceptance tests
   * and the app file naming the checks. Its work goes straight to the main branch, since nothing
   * else builds in the repo yet. A repo you already have is set up through a pull request instead.
   */
  private async scaffold(app: App): Promise<void> {
    // An earlier try's session, such as one a restart cut short, can't be sent to again.
    if (app.sessionId) {
      this.deps.sessions.seal(app.sessionId, `An earlier setup of ${app.name}, now read-only.`);
    }
    if (app.existing) return this.scaffoldExisting(app);
    // The setup works in the app's checkout and pushes it, so it must be the main branch, up to
    // date with any charter edits on GitHub.
    await this.onBase(app);
    await this.catchUp(app);
    const again = app.revise && app.acceptance !== null;
    const repair = !again && this.repairing(app);
    // A fix is measured from what's on GitHub: an earlier try that failed may have left commits
    // here. What's there is merged in by now, so the difference is only what the tries changed.
    const from = repair
      ? (await this.git(["rev-parse", `origin/${app.base}`], app.folder)).trim()
      : "";
    const setup = await this.runSetup(
      app,
      app.folder,
      again
        ? reviseSetupPrompt(app.name, false)
        : repair
          ? this.repairPrompt(app, false)
          : scaffoldPrompt(app.name),
      repair ? this.onlyLocked(app.folder, from) : undefined,
    );
    // Pushed even with a question to ask, so nothing waits only in this checkout while you answer.
    const asks = "question" in setup;
    await this.onBase(app);
    await this.commitLeftovers(app.folder, asks ? "Save the setup so far" : "Finish the setup");
    // A question ends the turn before the fix is checked, so anything else it changed is put back.
    if (repair && asks) await this.putBackUnlocked(app.folder, from);
    await this.git(["push", "origin", `HEAD:refs/heads/${app.base}`], app.folder);
    if (asks) return this.ask(app, setup.question, { kind: "charter", blocking: true });
    this.update(app, {
      checks: setup.checks,
      acceptance: setup.acceptance,
      revise: false,
      ...SET_UP,
    });
    if (repair) {
      const changed = await this.git(["diff", "--name-only", from, "HEAD"], app.folder);
      this.repaired(app, Boolean(changed.trim()), setup.reply);
    }
  }

  /**
   * Brings the app's checkout up to date with GitHub. A setup that failed may have left work here
   * that was never pushed, and your charter edits go straight to GitHub, so the two are merged,
   * keeping both. A merge that conflicts is undone, so the checkout is as good for the next try.
   */
  private async catchUp(app: App): Promise<void> {
    const { folder } = app;
    const theirs = `origin/${app.base}`;
    const behind = await this.git(["rev-list", "--count", `HEAD..${theirs}`], folder);
    if (Number(behind) === 0) return;
    const unfinished = await this.conflicts(folder);
    if (unfinished.length) {
      throw new Error(
        `the app's checkout at ${folder} has an unfinished merge, with conflicts in ${unfinished.join(", ")}. Finish or abort it there`,
      );
    }
    // git won't merge over changes that aren't committed.
    await this.commitLeftovers(folder, "Save the setup so far");
    try {
      // --ff, so a merge.ff setting of yours can't refuse the merge.
      await this.git(["merge", "--ff", "--no-edit", theirs], folder);
    } catch (error) {
      const files = this.stopping ? [] : await this.conflicts(folder).catch(() => []);
      await this.undoMerge(folder);
      if (!files.length) throw error;
      throw new Error(
        `the app's checkout at ${folder} and GitHub both changed ${files.join(", ")}, and git couldn't merge the two. Merge ${theirs} there yourself`,
        { cause: error },
      );
    }
  }

  /** The files a merge in `folder` left with conflicts. */
  private async conflicts(folder: string): Promise<string[]> {
    const files = await this.git(["diff", "-z", "--name-only", "--diff-filter=U"], folder);
    return files.split("\0").filter(Boolean);
  }

  /** Undoes a merge that failed, also while shutting down, if it got as far as starting. */
  private async undoMerge(folder: string): Promise<void> {
    if (!existsSync(path.join(folder, ".git", "MERGE_HEAD"))) return;
    try {
      await this.deps.exec("git", ["merge", "--abort"], { cwd: folder, env: this.gitEnv() });
    } catch (error) {
      console.error(`Couldn't undo the merge in ${folder}:`, message(error));
    }
  }

  /** Whether the setup's next run checks locked tests builds said were wrong. */
  private repairing(app: App): boolean {
    return app.acceptance !== null && Boolean(app.repairs?.length);
  }

  private repairPrompt(app: App, existing: boolean): string {
    const reports = (app.repairs ?? []).map(({ issue, report }) => ({
      issue,
      report,
      title: app.goals.find((goal) => goal.issue === issue)?.title ?? "",
    }));
    return repairTestsPrompt(app.name, existing, reports);
  }

  /** Sends a fix of the locked tests back to its agent when it changed anything else. */
  private onlyLocked(
    tree: string,
    from: string,
  ): () => Promise<{ why: string; detail: string } | null> {
    return async () => {
      await this.commitLeftovers(tree, "Fix the acceptance tests");
      // A rename would show only its new name, hiding a file moved in with the locked tests.
      const range = ["--no-renames", from, "HEAD"];
      const diff = await this.git(["diff", "-z", "--name-only", ...range], tree);
      const files = unlockedFiles(diff);
      if (!files.length) return null;
      return {
        why: `The fix changed files outside ${LOCKED} and ${LOCKED_SETUP}: ${files.join(", ")}`,
        detail: `Only the locked tests may change here. Put each back as it was (\`git checkout ${from} -- <path>\`, or delete a file you added).`,
      };
    };
  }

  /** Puts every file but the locked tests back as it was at commit `from`, and commits that. */
  private async putBackUnlocked(tree: string, from: string): Promise<void> {
    const others = [".", `:(exclude)${LOCKED}`, `:(exclude)${LOCKED_SETUP}`];
    await this.git(
      ["restore", `--source=${from}`, "--staged", "--worktree", "--", ...others],
      tree,
    );
    await this.commitLeftovers(tree, "Put back what isn't a locked test");
  }

  /**
   * Lets the goals that waited on a check of the locked tests go on: built again on the fixed
   * tests, or, when the agent kept them, rewritten from the charter with its reasons, which give
   * the rewrite something the charter alone didn't.
   */
  private repaired(app: App, fixed: boolean, summary: string): void {
    const said = head(summary.trim(), 2_000) || "The agent didn't say why.";
    for (const { issue } of app.repairs ?? []) {
      const goal = app.goals.find((entry) => entry.issue === issue);
      if (!goal || !isBuilding(goal)) continue;
      Object.assign(goal, { failures: 0, retryAt: 0 });
      if (fixed) {
        goal.handback = null;
        goal.answered = false;
      } else {
        const before = goal.handback ?? "Its build said a locked test was wrong.";
        goal.handback = `${before}\n\nAn agent checked the locked tests against the charter and kept them as they are: ${said}`;
        goal.answered = true;
      }
    }
    this.update(app, {
      repairs: [],
      note: fixed
        ? "An agent fixed the acceptance tests builds said were wrong. Checking the app"
        : "An agent found the acceptance tests right, so the goals that said otherwise are rewritten. Checking the app",
    });
  }

  /**
   * Runs the setup agent in `folder` until it leaves a good app file, and returns what's in it, or
   * the question it asks you instead. `verify` says what else is wrong, if anything, with any
   * detail for the agent, which gets one chance to put it right.
   */
  private async runSetup(
    app: App,
    folder: string,
    prompt: string,
    verify?: SetupVerify,
  ): Promise<SetupOutcome> {
    const session = this.setupSession(app, folder);
    try {
      return await this.setupTurns(app, session, folder, prompt, verify);
    } finally {
      this.sealSetup(app, session.id);
    }
  }

  /** Starts the setup agent's session in `folder`, with sending held until it's sealed. */
  private setupSession(app: App, folder: string): { id: string; key: string } {
    const session = this.deps.sessions.create(folder, {
      group: app.folder,
      title: `${app.name}: setup`,
    });
    const key = this.deps.sessions.hold(
      session.id,
      `The app orchestrator is setting up ${app.name} here. Sending is off while it works.`,
      app.checks,
    );
    this.update(app, { sessionId: session.id });
    return { id: session.id, key };
  }

  private sealSetup(app: App, sessionId: string): void {
    this.deps.sessions.seal(
      sessionId,
      `The app orchestrator's setup of ${app.name} is over, so this session is read-only.`,
    );
  }

  /**
   * Sends the setup agent `prompt` in its session, then checks what it left as `runSetup` says,
   * with one more turn to put anything wrong right.
   */
  private async setupTurns(
    app: App,
    session: { id: string; key: string },
    folder: string,
    prompt: string,
    verify: SetupVerify = async () => null,
  ): Promise<SetupOutcome> {
    let next = prompt;
    for (let round = 0; ; round += 1) {
      const run = await runAgentTurn(
        this.deps.sessions,
        session.id,
        session.key,
        next,
        undefined,
        undefined,
        {
          job: appJob(app),
          stage: "setup",
        },
      );
      this.live();
      if (run.stopped) throw new Error("the setup agent was stopped");
      if (run.error) throw new Error(`the setup agent's run failed: ${run.error}`);
      const reply = this.clean(run.reply);
      const question = charterQuestion(reply);
      if (question) return { question };
      const setup = readAppFile(folder);
      let wrong: { why: string; detail: string };
      if (typeof setup === "string") {
        wrong = { why: `${APP_FILE.replaceAll("\\", "/")} ${setup}`, detail: "" };
      } else {
        const found = await verify(setup.checks);
        if (!found) return { ...setup, reply };
        wrong = found;
      }
      if (round >= 1) throw new Error(wrong.why);
      next = `${wrong.why}. Fix it and commit, then reply again. ${wrong.detail}`.trim();
    }
  }

  /**
   * Has an agent set up a repo you already have, in a throwaway checkout of the app's branch, and
   * merges that into it as a pull request once the checks pass, after Copilot's review when it
   * gives one. A try that stops before the pull request is open starts over from the branch, with
   * any answer you gave in its charter. One that stops before Copilot's review is over and worked
   * through waits for it again.
   */
  private async scaffoldExisting(app: App): Promise<void> {
    if (app.setupPr) {
      const saved = app.setupPr.copilot ? await this.resumeCopilot(app, app.setupPr) : null;
      return this.mergeSetup(app, saved ?? app.setupPr);
    }
    const again = app.revise && app.acceptance !== null;
    const repair = !again && this.repairing(app);
    const tree = await this.scratchTree(app, "setup");
    const session = this.setupSession(app, tree);
    let pr: SetupPr;
    try {
      const from = repair ? (await this.git(["rev-parse", "HEAD"], tree)).trim() : null;
      const { verify, checkedAt } = this.setupChecks(tree, from);
      const setup = await this.setupTurns(
        app,
        session,
        tree,
        again
          ? reviseSetupPrompt(app.name, true)
          : repair
            ? this.repairPrompt(app, true)
            : existingSetupPrompt(app.name),
        verify,
      );
      if ("question" in setup) {
        return this.ask(app, setup.question, { kind: "charter", blocking: true });
      }
      const { checks, acceptance } = setup;
      const [sha, main] = (await this.git(["rev-parse", "HEAD", `origin/${app.base}`], tree))
        .trim()
        .split(/\s+/);
      // It may be set up already, such as by an app you took off the list, and an agent checking
      // locked tests may have kept them all.
      if (!sha || sha === main) {
        this.update(app, { checks, acceptance, revise: false, ...SET_UP });
        if (repair) this.repaired(app, false, setup.reply);
        return;
      }
      const branch = setupBranch(app);
      // Over an earlier try's, which is given up.
      await this.git(["push", "--force", "origin", `HEAD:refs/heads/${branch}`], tree);
      const title = again
        ? reviseTitle(app.name)
        : repair
          ? repairTitle(app.name)
          : `Set up ${app.name}`;
      const fix = repair ? head(setup.reply.trim(), 4_000) : undefined;
      const url = await this.openSetupPr(app, tree, branch, title, setup, fix);
      // Saved before the wait for Copilot, so a restart during it, or while its comments are
      // worked through, doesn't open another pull request, and does wait for the review again.
      pr = { url, sha, revise: again, ...(fix !== undefined && { repair: fix }), copilot: true };
      this.update(app, {
        checks,
        acceptance,
        setupPr: pr,
        revise: false,
        note: "Set up. Asking Copilot to review the setup's pull request, and waiting for its review",
      });
      const { comments, note } = await this.copilotReview(app, pr, tree);
      pr = comments.length
        ? await this.copilotFix(
            app,
            pr,
            { comments, note },
            { tree, branch, fix, session, verify, force: false },
            checkedAt,
          )
        : this.reviewed(app, pr, note);
    } finally {
      this.sealSetup(app, session.id);
      await this.dropTree(app, tree);
    }
    await this.mergeSetup(app, pr);
  }

  /**
   * Checks what a setup agent left in `tree`: each of its checks passes, at one commit, leaving
   * nothing to commit, and a fix of locked tests made from commit `from` changed nothing else.
   * `checkedAt` is the commit the checks last all passed on.
   */
  private setupChecks(
    tree: string,
    from: string | null,
  ): { verify: SetupVerify; checkedAt: () => string } {
    const locked = from === null ? null : this.onlyLocked(tree, from);
    let checkedAt = "";
    const verify: SetupVerify = async (checks) => {
      const outside = locked ? await locked() : null;
      if (outside) return outside;
      // Committed first, so files the checks leave behind aren't part of the setup.
      await this.commitLeftovers(tree, "Finish the setup");
      const headSha = async () => (await this.git(["rev-parse", "HEAD"], tree)).trim();
      const sha = await headSha();
      for (const command of checks) {
        this.live();
        const outcome = await this.deps.runCheck(command, tree, this.controller.signal);
        this.live();
        if (!outcome.ok) {
          return { why: howFailed(command, outcome), detail: outputEnd(outcome) };
        }
        // What merges must be what every check passed on.
        const now = await headSha();
        if (now !== sha) {
          return {
            why: `\`${command}\` left another commit checked out`,
            detail: `It was at ${sha} and is now at ${now}. Checks mustn't commit, check out, reset or rebase.`,
          };
        }
        // With -z, a rename would list its old name as an entry of its own, so it's two changes.
        const changed = await this.git(
          ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=no"],
          tree,
        );
        if (changed) {
          return {
            why: `\`${command}\` changed files that are in the repo`,
            detail: `Running the checks must leave nothing to commit. It changed:\n\n${gitLines(changed).join("\n")}`,
          };
        }
      }
      checkedAt = sha;
      return null;
    };
    return { verify, checkedAt: () => checkedAt };
  }

  /**
   * Asks Copilot to review the setup's pull request before it merges, as autopilot does a goal's,
   * and waits for its review. Copilot isn't asked twice about one commit, so a try after a restart
   * waits for the review it was asked for then.
   */
  private async copilotReview(
    app: App,
    pr: SetupPr,
    cwd: string,
  ): Promise<{ comments: CopilotComment[]; note: string }> {
    const review = await this.deps.autopilot.reviewByCopilot(
      { repo: app.repo ?? "", base: app.base, url: pr.url, sha: pr.sha },
      cwd,
    );
    this.live();
    return review;
  }

  /** Saves that Copilot's review is over and worked through, and returns the pull request. */
  private reviewed(app: App, pr: SetupPr, why: string): SetupPr {
    const done = { ...pr, copilot: false };
    this.update(app, { setupPr: done, note: `Set up. ${why} Merging the setup's pull request` });
    return done;
  }

  /**
   * After a restart cut Copilot's review of the setup's pull request short, or the setup agent's
   * work on its comments, waits for that review again, and has a new setup agent work through
   * any comments in a fresh checkout of the commit that was checked, with the same checks as the
   * first setup. Returns the pull request as it is to merge, or null when it's no longer open, so
   * merging says what became of it.
   */
  private async resumeCopilot(app: App, pr: SetupPr): Promise<SetupPr | null> {
    if ((await this.setupPrState(app, pr)).state !== "OPEN") return null;
    this.update(app, {
      note: "A restart came before Copilot's review of the setup's pull request was worked through. Waiting for its review again",
    });
    const { comments, note } = await this.copilotReview(app, pr, app.folder);
    if (!comments.length) return this.reviewed(app, pr, note);
    const tree = await this.scratchTree(app, "setup");
    const branch = setupBranch(app);
    // What the comments are on, and not any fix a restart came before saving, which is given up.
    await this.git(["fetch", "origin", `refs/heads/${branch}`], tree);
    await this.git(["checkout", "--detach", pr.sha], tree);
    const session = this.setupSession(app, tree);
    try {
      const repair = pr.repair !== undefined;
      const from = repair
        ? (await this.git(["merge-base", `origin/${app.base}`, pr.sha], tree)).trim()
        : null;
      const { verify, checkedAt } = this.setupChecks(tree, from);
      return await this.copilotFix(
        app,
        pr,
        { comments, note },
        { tree, branch, fix: pr.repair, session, verify, force: true, resumed: true },
        checkedAt,
      );
    } finally {
      this.sealSetup(app, session.id);
      await this.dropTree(app, tree);
    }
  }

  /**
   * Has the setup agent work through the comments Copilot left on the setup's pull request. A fix
   * whose checks pass is pushed to the pull request, which then merges at that commit. One that
   * doesn't pass, or that asks a question instead, is dropped, and the setup merges as first
   * checked. Copilot isn't asked to review the fix. Returns the pull request as it is to merge.
   */
  private async copilotFix(
    app: App,
    pr: SetupPr,
    review: { comments: CopilotComment[]; note: string },
    work: {
      tree: string;
      branch: string;
      fix: string | undefined;
      session: { id: string; key: string };
      verify: SetupVerify;
      /** Whether the push may replace a fix a restart came before saving. */
      force: boolean;
      /** Whether it's a new agent, after a restart, which isn't told what the setup is. */
      resumed?: boolean;
    },
    checkedAt: () => string,
  ): Promise<SetupPr> {
    const { comments, note } = review;
    this.update(app, { note: "The setup agent is working through Copilot's comments" });
    let fixed: SetupOutcome | null = null;
    /** Why the fix is dropped, when it is. */
    let dropped = "";
    try {
      fixed = await this.setupTurns(
        app,
        work.session,
        work.tree,
        copilotFixPrompt(
          comments,
          work.resumed
            ? `You're in a worktree of the pull request that sets up this repo so other AI agents can build ${app.name}, the work its ${CHARTER} describes, goal by goal. Its acceptance tests are under ${LOCKED}, and ${APP_FILE.replaceAll("\\", "/")} lists the checks every build must pass. Make sure they pass. Don't make a branch, push or open a pull request. Then reply again, saying which comments you didn't act on and why.`
            : "Then reply again, saying which comments you didn't act on and why.",
        ),
        work.verify,
      );
    } catch (error) {
      if (this.stopping) throw error;
      dropped = `its fix failed: ${message(error)}`;
    }
    if (fixed && "question" in fixed) dropped = "its agent asked a question instead of fixing them";
    const sha = checkedAt();
    if (!fixed || "question" in fixed || sha === pr.sha) {
      const why = dropped
        ? `Copilot left comments on it, but ${dropped}, so it merges as first checked.`
        : "Copilot left comments on it, and its agent changed nothing for them.";
      return this.reviewed(app, pr, why);
    }
    // What merges must be what every check passed on, and is saved as soon as it's pushed, so a
    // later try merges it.
    const push = work.force ? ["push", "--force"] : ["push"];
    await this.git([...push, "origin", `${sha}:refs/heads/${work.branch}`], work.tree);
    const next = { ...pr, sha, copilot: false };
    this.update(app, {
      checks: fixed.checks,
      acceptance: fixed.acceptance,
      setupPr: next,
      note: `Set up. ${note} Merging the setup's pull request`,
    });
    // The checks it lists may have changed. A description that can't be updated holds nothing up.
    try {
      await this.gh(
        ["pr", "edit", pr.url, "--body-file", "-"],
        work.tree,
        this.setupPrBody(app, fixed, work.fix),
      );
    } catch (error) {
      if (this.stopping) throw error;
      console.error(`Couldn't update the description of ${pr.url}:`, message(error));
    }
    return next;
  }

  /** Opens the setup's pull request, or finds the one an earlier try opened, and returns its URL. */
  private async openSetupPr(
    app: App,
    tree: string,
    branch: string,
    title: string,
    setup: { checks: string[]; acceptance: string },
    /** What an agent fixed in locked tests builds said were wrong, when that's what it's for. */
    fix?: string,
  ): Promise<string> {
    const args = ["--repo", app.repo ?? "", "--base", app.base, "--head", branch];
    return this.createPr([...args, "--title", title], tree, this.setupPrBody(app, setup, fix));
  }

  /** The description of the setup's pull request. */
  private setupPrBody(
    app: App,
    setup: { checks: string[]; acceptance: string },
    fix: string | undefined,
  ): string {
    return [
      fix === undefined
        ? `Sets this repo up so Model Switchboard can build ${app.name}, the work in \`${CHARTER}\`, goal by goal. It merges itself into \`${app.base}\`, and so does each goal.`
        : `Fixes acceptance tests that builds of ${app.name} said were wrong, after an agent checked them against \`${CHARTER}\`. Builds can't change \`${LOCKED}\`, so this merges itself into \`${app.base}\` and the goals they held go on.\n\n${fix || "The agent didn't summarize the fix."}`,
      "",
      `- The acceptance tests, under \`${LOCKED}\`, come from the charter. They fail until the work is done: \`${setup.acceptance}\``,
      "- Every goal must pass these checks, which pass here too:",
      ...setup.checks.map((check) => `  - \`${check}\``),
      "",
    ].join("\n");
  }

  /** Opens a pull request, or finds the open one between the same branches, and returns its URL. */
  private async createPr(args: string[], cwd: string, body: string): Promise<string> {
    const url = /https:\/\/\S+\/pull\/\d+/;
    let said: string;
    try {
      said = await this.gh(["pr", "create", ...args, "--body-file", "-"], cwd, body);
    } catch (error) {
      // A restart came between opening it and saving that: it now has this try's commits.
      const output = error instanceof ExecError ? error.output : "";
      if (!/already exists/i.test(output) || !url.test(output)) throw error;
      said = output;
    }
    const found = said.match(url)?.[0];
    if (!found) throw new Error(`gh didn't say which pull request it opened: ${said.trim()}`);
    return found;
  }

  /** What GitHub says of the setup's pull request: its state, title and the branch it goes into. */
  private async setupPrState(
    app: App,
    pr: SetupPr,
  ): Promise<{ state: string | undefined; title: string | undefined; into: string | undefined }> {
    const fields = "state,title,baseRefName";
    const view = await this.gh(["pr", "view", pr.url, "--json", fields], app.folder);
    const { state, title, baseRefName } = JSON.parse(view) as Record<string, string | undefined>;
    return { state: state?.toUpperCase(), title, into: baseRefName };
  }

  /**
   * Merges the setup's pull request, at the commit whose checks passed. One you merged yourself
   * counts. After one you closed, or once the branch it merges into has moved on from what was checked, the
   * setup starts over.
   */
  private async mergeSetup(app: App, pr: SetupPr): Promise<void> {
    const look = () => this.setupPrState(app, pr);
    const before = await look();
    // One saved before it was recorded says what it's for in its title.
    const revise = pr.revise ?? before.title === reviseTitle(app.name);
    const repair = pr.repair !== undefined;
    const startOver = (why: string): never => {
      this.update(app, {
        setupPr: null,
        // Back to what this setup was for: a fix of locked tests, which stay asked for, an edited
        // charter's tests, or the repo's first.
        ...(repair
          ? {}
          : revise
            ? { revise: true }
            : { revise: false, checks: [], acceptance: null }),
      });
      throw new Error(`${why}, so the setup starts over`);
    };
    if (before.state === "CLOSED") startOver(`${pr.url} was closed without merging`);
    if (before.state !== "MERGED") {
      // Opened into your main branch, before the app had one of its own.
      if (before.into && before.into !== app.base) {
        await this.gh(["pr", "edit", pr.url, "--base", app.base], app.folder);
      }
      // GitHub can't be told which commit to merge onto, so a base that moves in the moment
      // between this and the merge isn't caught here. Where the branch's own rules refuse that
      // merge, the next try gets here and starts over. Where they don't, the app's next step
      // runs every check on it before any goal is built on it.
      await this.git(["fetch", "origin", "--prune"], app.folder);
      try {
        await this.git(["merge-base", "--is-ancestor", `origin/${app.base}`, pr.sha], app.folder);
      } catch {
        this.live();
        startOver(`${app.base} moved on after the setup was checked`);
      }
      try {
        await this.gh(
          ["pr", "merge", pr.url, "--squash", "--match-head-commit", pr.sha],
          app.folder,
        );
      } catch (error) {
        throw new Error(`couldn't merge ${pr.url}: ${message(error)}`, { cause: error });
      }
      // A repo with a merge queue takes the merge without doing it yet.
      if ((await look()).state !== "MERGED") {
        throw new Error(`GitHub doesn't show ${pr.url} merged yet`);
      }
    }
    await this.git(["fetch", "origin", "--prune"], app.folder);
    this.update(app, { setupPr: null, ...SET_UP });
    if (repair) this.repaired(app, true, pr.repair ?? "");
  }

  /**
   * Checks the whole app, with all that has merged, in a throwaway checkout: the build checks, then the
   * acceptance tests, then, once they pass, a model's judgement against the charter.
   */
  private async check(app: App): Promise<void> {
    this.update(app, { again: false });
    const tree = await this.scratchTree(app, "check");
    try {
      let output = "";
      for (const command of [...app.checks, app.acceptance ?? ""]) {
        if (!command) continue;
        this.live();
        const outcome = await this.deps.runCheck(command, tree, this.controller.signal);
        this.live();
        output = outcome.output;
        if (outcome.ok) continue;
        const acceptance = command === app.acceptance;
        this.update(app, {
          step: "plan",
          failures: 0,
          failing: command,
          findings: `${howFailed(command, outcome)}. ${outputEnd(outcome)}`,
          note: acceptance
            ? "The acceptance tests don't pass yet. Planning what's next"
            : `\`${command}\` fails on ${app.base}. Planning a fix`,
        });
        return;
      }
      const files = await this.git(["ls-files", "-z"], tree);
      const answer = await askModels(
        this.deps.engine,
        appCheckPrompt({ charter: await this.charterText(app), goals: app.goals, output, files }),
        {
          accept: parseAppVerdict,
          clean: this.deps.clean,
          effort: ASK_EFFORT.decides,
          noAnswer: "no model gave a verdict",
          signal: this.controller.signal,
          live: () => this.live(),
          timeoutMs: this.deps.askMs,
          tag: { job: appJob(app), stage: "app check" },
        },
      );
      this.live();
      if ("why" in answer) throw new Error(`the acceptance tests pass, but ${answer.why}`);
      if (answer.result.done && (app.again || app.goals.some(isBuilding))) {
        // It's done once the goals still being built are over and it's still found so.
        this.update(app, {
          step: app.again ? "check" : "build",
          failures: 0,
          findings: null,
          note: `The app meets its charter so far. ${app.again ? "Checking it again" : this.buildingNote(app)}`,
        });
        return;
      }
      if (answer.result.done) {
        const finalPr = await this.openFinalPr(app, answer.label);
        const merge = finalPr
          ? ` It's on ${app.base}, and its pull request into ${app.mergeInto} is yours to merge.`
          : "";
        this.update(app, {
          step: "done",
          failures: 0,
          findings: null,
          failing: null,
          queue: null,
          finalPr,
          note: `Done: the acceptance tests pass, and ${answer.label} judged that the app meets its charter.${merge}`,
        });
        return;
      }
      this.update(app, {
        step: "plan",
        failures: 0,
        failing: null,
        findings: `The acceptance tests pass, but ${answer.label} judged that the app doesn't meet its charter yet:\n\n${head(answer.result.findings, MAX_FINDINGS)}`,
        note: "The acceptance tests pass, but the charter isn't met yet. Planning what's next",
      });
    } finally {
      await this.dropTree(app, tree);
    }
  }

  /** What an app's goals are at, for its note. */
  private buildingNote(app: App): string {
    const going = app.goals.filter((goal) => isBuilding(goal) && !this.waitsFor(app, goal));
    if (going.length) return `Building ${named(going)}`;
    return `Waiting for you on ${named(app.goals.filter(isBuilding))}`;
  }

  /** Leaves an app to its goals, or has it checked again if one merged since its last check began. */
  private planned(app: App): void {
    this.update(app, {
      step: app.again ? "check" : "build",
      failures: 0,
      note: app.again ? "A goal merged. Checking the app" : this.buildingNote(app),
    });
  }

  /**
   * Has a model pick the next goals from the charter, as many as there is room for beside the ones
   * in progress, and files them as issues in the repo. It may queue more to build after those,
   * which start here as what they need merges, with no model asked, until something the queue was
   * planned from changes.
   */
  private async plan(app: App): Promise<void> {
    const left = app.maxGoals - app.goals.length;
    const building = app.goals.filter(isBuilding).length;
    const room = Math.min((this.deps.atOnce ?? 1) - building, left);
    // What the last check found is out of date once a goal has merged since it began. With none
    // still being built, the app is checked again first. Each goal ends once, so this can't loop.
    if (building ? room <= 0 : app.again) return this.planned(app);
    if (left <= 0) {
      this.ask(
        app,
        `${app.name} has filed ${app.goals.length} goals, all the config allows, without meeting its charter. Answer to allow ${this.deps.config.maxGoals} more.`,
        { kind: "goals", blocking: true },
      );
      return;
    }
    const ahead = this.deps.config.planAhead;
    const charter = await this.charterText(app);
    const queued = ahead > 0 ? (app.queue?.goals ?? []) : [];
    const files = await this.git(
      ["ls-tree", "-r", "-z", "--name-only", `origin/${app.base}`],
      app.folder,
    );
    let why = queued.length ? this.replanWhy(app, charter) : null;
    if (queued.length && !why) {
      const ready = this.ready(app, files).slice(0, room);
      for (const goal of ready) await this.file(app, goal, goal.key);
      // What's left waits for the goals it needs, which are being built.
      if (ready.length || building) return this.planned(app);
      why = "none of them can start: what they need hasn't merged and isn't being built";
    }
    const answer = await askModels(
      this.deps.engine,
      planPrompt({
        name: app.name,
        charter,
        goals: app.goals,
        findings: app.findings,
        files,
        waiting: app.questions.filter((question) => !question.answered).map((q) => q.text),
        existing: app.existing,
        room,
        ahead,
        queued,
        why,
      }),
      {
        accept: parsePlan,
        clean: this.deps.clean,
        effort: ASK_EFFORT.decides,
        replySchema: planSchema({ ahead, queued: queued.length }),
        noAnswer: "no model gave a plan",
        signal: this.controller.signal,
        live: () => this.live(),
        timeoutMs: this.deps.askMs,
        tag: { job: appJob(app), stage: "plan" },
      },
    );
    this.live();
    if ("why" in answer) throw new Error(answer.why);
    const { questions } = answer.result;
    const picked = this.resolvePlan(app, answer.result, queued, files);
    const goals = picked.now.slice(0, room);
    // Goals picked beyond the room go first in the queue, since they need nothing more.
    const queue = [...picked.now.slice(room), ...picked.queue].slice(0, ahead);
    // What a goal cut from the plan was to give can't be waited for.
    const kept = new Set([...goals, ...queue].map((goal) => goal.key));
    this.update(app, {
      // With planAhead at 0, a queue saved before is dropped, so nothing starts from it.
      queue:
        ahead > 0
          ? {
              goals: queue.map((goal) => ({
                ...goal,
                needs: goal.needs.filter((need) => need.startsWith("#") || kept.has(need)),
              })),
              charter: fingerprint(charter),
              failing: app.failing ?? null,
              stale: null,
            }
          : null,
    });
    // Queued goals that need nothing still being built start now too, in the room left.
    const ready = this.ready(app, files).slice(0, room - goals.length);
    // Goals that were in progress may have merged meanwhile, which leaves something to check.
    const idle = !goals.length && !ready.length && !app.again && !building;
    // A question you've been asked before isn't asked again.
    const asked = new Set(app.questions.map((question) => question.text.toLowerCase()));
    const fresh = questions.filter((question) => !asked.has(question.toLowerCase()));
    for (const question of fresh) this.ask(app, question, { kind: "charter", blocking: idle });
    if (idle) {
      // Nothing to build, so it can't go on without what it has asked you already either.
      const open = app.questions.filter(
        ({ answered, kind, issue }) => !answered && kind === "charter" && issue === null,
      );
      const [first] = open;
      if (!first) throw new Error("the plan has no goal, and only questions already asked");
      for (const question of open) question.blocking = true;
      this.update(app, { note: `Waiting for you: ${first.text}` });
      return;
    }
    for (const goal of goals) await this.file(app, goal, goal.key);
    for (const goal of ready) await this.file(app, goal, goal.key);
    this.planned(app);
  }

  /**
   * The goals of a plan to start now, and the ones it queues, each with a key and what it needs as
   * keys of goals in the plan or `#12`. A goal kept from the queue keeps its key, and what it
   * needed unless the plan says again. Needs on goals that aren't there, or that come
   * later in the plan, are left out, since nothing could meet them.
   */
  private resolvePlan(
    app: App,
    plan: Plan,
    queued: QueuedGoal[],
    tree: string,
  ): { now: QueuedGoal[]; queue: QueuedGoal[] } {
    const all = [...plan.goals, ...(plan.queue ?? [])];
    const keyed = all.map((goal) => {
      const kept = "queued" in goal ? queued[goal.queued - 1] : undefined;
      if ("queued" in goal && !kept) return null;
      const title = kept ? kept.title : (goal as { title: string }).title;
      const text = cleanDraft(kept ? kept.text : (goal as { text: string }).text);
      const planned = (kept ?? goal) as PlannedGoal;
      const files = startFiles(planned.files ?? [], tree);
      const size = planned.size;
      return text ? { key: kept?.key ?? randomUUID(), title, text, size, files, kept, goal } : null;
    });
    const filed = new Set(app.goals.map((goal) => `#${goal.issue}`));
    const resolved = keyed.map((entry, at) => {
      if (!entry) return null;
      const earlier = new Set(keyed.slice(0, at).flatMap((other) => (other ? [other.key] : [])));
      const named = entry.goal.needs?.map((need) => {
        if ("issue" in need) return `#${need.issue}`;
        if ("goal" in need) return keyed[need.goal - 1]?.key ?? "";
        return queued[need.queued - 1]?.key ?? "";
      });
      const needs = (named ?? entry.kept?.needs ?? []).filter(
        (need, index, list) =>
          (filed.has(need) || earlier.has(need)) && list.indexOf(need) === index,
      );
      const { key, title, text, size, files } = entry;
      return { key, title, text, needs, ...(size && { size }), ...(files.length && { files }) };
    });
    const present = (goals: (QueuedGoal | null)[]) =>
      goals.filter((goal): goal is QueuedGoal => goal !== null);
    const start = plan.goals.length;
    return { now: present(resolved.slice(0, start)), queue: present(resolved.slice(start)) };
  }

  /**
   * The queued goals whose needs have all merged, in order, with their files as the repo's files,
   * `tree`, now have them: a file planned as new may have been added since.
   */
  private ready(app: App, tree: string): QueuedGoal[] {
    const merged = new Set(
      app.goals.filter((goal) => goal.state === "merged").map((goal) => `#${goal.issue}`),
    );
    return (app.queue?.goals ?? [])
      .filter((goal) => goal.needs.every((need) => merged.has(need)))
      .map((goal) => ({ ...goal, files: startFiles(goal.files ?? [], tree) }));
  }

  /** Why the goals queued ahead are planned again before more of them start, or null if not. */
  private replanWhy(app: App, charter: string): string | null {
    const queue = app.queue;
    if (!queue) return null;
    if (queue.stale) return queue.stale;
    if (queue.charter !== fingerprint(charter)) return "the charter changed";
    const failing = app.failing ?? null;
    if (failing === queue.failing) return null;
    return failing
      ? `the app check now fails \`${failing}\``
      : "the app check's commands now pass, and a model judged that the charter isn't met yet";
  }

  /** Has the goals queued ahead planned again before any more of them start. */
  private unsettle(app: App, why: string): void {
    if (app.queue && !app.queue.stale) app.queue.stale = why;
  }

  /**
   * Files a planned goal as an issue in the app's repo, with the files its build starts from under
   * a heading of their own, outside the goal, so they're background and never a point to meet. One
   * from the queue leaves it, and goals queued after it that need it name it by its issue from then
   * on.
   */
  private async file(app: App, goal: PlannedGoal, key: string | null = null): Promise<void> {
    const body = [
      `Planned by Model Switchboard toward the charter of ${app.name}, as one goal a single build can meet.`,
      "",
      "## Goal",
      "",
      goal.text,
      "",
      ...(goal.files?.length
        ? [
            "## Start here",
            "",
            "The planner expects a build of this goal to read or change these files first, and to add the ones marked new. They're a starting point, not a requirement: other files may need changing too.",
            "",
            ...goal.files.map((file) => `- \`${file.path}\`${file.new ? " (new)" : ""}`),
            "",
          ]
        : []),
    ].join("\n");
    const created = await this.gh(
      ["issue", "create", "--repo", app.repo ?? "", "--title", goal.title, "--body-file", "-"],
      app.folder,
      body,
    );
    const url = created.match(/https:\/\/\S+\/issues\/(\d+)/);
    if (!url) throw new Error(`gh didn't say which issue it made: ${created.trim()}`);
    const issue = Number(url[1]);
    app.goals.push({
      issue,
      title: goal.title,
      url: url[0],
      ...(goal.size && { size: goal.size }),
      tries: 0,
      state: "building",
      ...(goal.files?.length && { files: goal.files }),
    });
    if (key && app.queue) {
      app.queue.goals = app.queue.goals
        .filter((entry) => entry.key !== key)
        .map((entry) => ({
          ...entry,
          needs: entry.needs.map((need) => (need === key ? `#${issue}` : need)),
        }));
    }
    this.save();
  }

  /** Records that a goal is over, and has the app checked: now, or after what it's doing. */
  private over(app: App, goal: AppGoal, state: "merged" | "closed"): void {
    goal.state = state;
    if (state === "closed") this.unsettle(app, `#${goal.issue} ${goal.title} was closed unmerged`);
    const what =
      state === "merged" ? `Merged #${goal.issue} ${goal.title}` : `#${goal.issue} was closed`;
    this.update(
      app,
      app.step === "build"
        ? { step: "check", failures: 0, retryAt: 0, note: `${what}. Checking the app` }
        : { again: true },
    );
  }

  /**
   * Has autopilot build a goal to a merged pull request. A goal that comes back to be refined
   * waits for you, and is never built again as it is; so does one whose build you stopped, until
   * you answer; a build that fails for another reason is tried again, then asked about.
   */
  private async build(app: App, goal: AppGoal): Promise<void> {
    const issue = JSON.parse(
      await this.gh(
        ["issue", "view", String(goal.issue), "--repo", app.repo ?? "", "--json", "state"],
        app.folder,
      ),
    ) as { state?: string };
    if (issue.state?.toUpperCase() === "CLOSED") {
      // Closed without the orchestrator seeing it merge, such as by hand or across a restart: the
      // next check shows what is in the repo, and the plan goes on from there.
      return this.over(app, goal, "closed");
    }
    // Only merging into your main branch closes an issue, so one that merged into the app's own,
    // by hand or just before a restart, is still open.
    if (app.mergeInto && (await this.mergedGoal(app, goal))) {
      return this.over(app, goal, "merged");
    }
    const repo: AutopilotRepo = {
      folder: app.folder,
      checks: app.checks,
      locked: [LOCKED, LOCKED_SETUP],
      autoMerge: true,
      ...(app.mergeInto && { base: app.base }),
    };
    const build = await this.deps.autopilot.buildIssue(repo, goal.issue, { size: goal.size });
    this.live();
    if (!build) {
      goal.retryAt = this.now() + BUSY_WAIT_MS;
      this.say(
        app,
        `#${goal.issue} waits for a free build slot: autopilot is paused or at its caps, under Autopilot on the dashboard.`,
      );
      return;
    }
    Object.assign(goal, { sessionId: build.sessionId ?? null, prUrl: build.prUrl ?? null });
    if (build.state === "merged") return this.over(app, goal, "merged");
    this.pointToApp(app, build.sessionId);
    if (build.state === "refine-goal") {
      this.unsettle(app, `#${goal.issue} ${goal.title} came back to be refined`);
      goal.handback = build.handback || build.note || "The build didn't say why.";
      goal.answered = false;
      if (build.lockedTest && (goal.repairs ?? 0) < MAX_REPAIRS) {
        return this.queueRepair(app, goal, build.lockedTest);
      }
      return this.askToRefine(app, goal);
    }
    if (build.noJudge) {
      // Built, and its checks pass. Trying again can't free a model to judge it, so this isn't a
      // try, and nothing is asked: a limit resetting, a key or a config change frees one.
      goal.retryAt = this.now() + JUDGE_WAIT_MS;
      this.say(
        app,
        `#${goal.issue} passes its checks and waits for a model to check its goal: ${build.noJudge}. Autopilot looks again every ${JUDGE_WAIT_MS / 60_000} minutes.`,
      );
      return;
    }
    if (build.stopped) {
      // You stopped it: building it again by itself would undo that, so it waits for your answer.
      // That isn't a try, and answering starts its tries over anyway.
      this.unsettle(app, `#${goal.issue} ${goal.title} was stopped`);
      this.ask(app, `#${goal.issue} ${goal.title} was stopped by hand. Answer to build it again.`, {
        kind: "retry",
        blocking: true,
        issue: goal.issue,
      });
      return;
    }
    goal.tries += 1;
    if (goal.tries < this.deps.config.goalTries) {
      goal.retryAt = this.now() + BUSY_WAIT_MS;
      this.say(app, `#${goal.issue}'s build stopped: ${build.note} Trying again.`);
      return;
    }
    this.unsettle(app, `#${goal.issue} ${goal.title} failed to build`);
    this.ask(
      app,
      `#${goal.issue} ${goal.title} didn't build after ${goal.tries} tries. The last one stopped: ${build.note} Answer to try again.`,
      { kind: "retry", blocking: true, issue: goal.issue },
    );
  }

  /**
   * Holds a goal whose build said a locked test is wrong until an agent has checked the tests
   * against the charter, which happens once the goals at work are over.
   */
  private queueRepair(app: App, goal: AppGoal, report: string): void {
    goal.repairs = (goal.repairs ?? 0) + 1;
    const others = (app.repairs ?? []).filter((entry) => entry.issue !== goal.issue);
    this.update(app, {
      repairs: [...others, { issue: goal.issue, report }],
      note: `#${goal.issue}'s build says a locked acceptance test is wrong. An agent checks it against the charter once the goals at work are over`,
    });
  }

  /**
   * A goal's build session is read-only once the build is over, and says so. It also says where
   * to answer, since a message there would reach neither the app nor its charter. Only a session
   * autopilot sealed is touched: one held still, as a shutdown leaves it, isn't over.
   */
  private pointToApp(app: App, sessionId: string | null | undefined): void {
    if (!sessionId) return;
    let session: ReturnType<OrchestratorDeps["sessions"]["get"]>;
    try {
      session = this.deps.sessions.get(sessionId);
    } catch {
      return; // You deleted it.
    }
    if (!session.sealed || !session.held) return;
    this.deps.sessions.seal(
      sessionId,
      `${session.held} ${app.name} goes on from the Apps panel, where anything it needs from you waits. Answering a charter question there adds your answer to the charter.`,
    );
  }

  /** Whether a pull request for a goal has merged into the app's own branch. */
  private async mergedGoal(app: App, goal: AppGoal): Promise<boolean> {
    const merged = JSON.parse(
      await this.gh(
        [
          "pr",
          "list",
          "--repo",
          app.repo ?? "",
          "--base",
          app.base,
          "--state",
          "merged",
          "--limit",
          "500",
          "--json",
          "headRefName",
        ],
        app.folder,
      ),
    ) as { headRefName: string }[];
    return merged.some(
      ({ headRefName }) =>
        headRefName.startsWith(`switchboard/${goal.issue}-`) && headRefName !== setupBranch(app),
    );
  }

  /**
   * Asks you how a goal that came back to be refined should go on. Building it again as it is, or
   * rewriting it from the charter that gave it, would only spend tokens to come back the same way.
   */
  private askToRefine(app: App, goal: AppGoal): void {
    const reason = goal.handback ?? "The build didn't say why.";
    // The question goes into the charter with your answer, so it holds no build output; the
    // reason is in the note and on the issue.
    this.ask(
      app,
      `How should #${goal.issue} ${goal.title} go on? ${REFINE_ASKED}, and it isn't built again until you answer.`,
      { kind: "charter", blocking: true, issue: goal.issue },
    );
    this.update(app, {
      note: `Waiting for you on #${goal.issue}. The last build said: ${reason}`,
    });
  }

  /**
   * Rewrites a goal that came back, from the charter with your answer in it, or asks you what the
   * charter can't say.
   */
  private async rewrite(app: App, goal: AppGoal): Promise<void> {
    const reason = goal.handback ?? "The build didn't say why.";
    // Such as one saved by a version that rewrote goals by itself.
    if (!goal.answered) return this.askToRefine(app, goal);
    const issue = JSON.parse(
      await this.gh(
        ["issue", "view", String(goal.issue), "--repo", app.repo ?? "", "--json", "body"],
        app.folder,
      ),
    ) as { body?: string };
    const body = issue.body ?? "";
    const answer = await askModels(
      this.deps.engine,
      rewritePrompt({
        charter: await this.charterText(app),
        issue: goal.issue,
        title: goal.title,
        goal: goalOf(body) ?? "(The issue has no goal.)",
        reason,
      }),
      {
        accept: parseRewrite,
        clean: this.deps.clean,
        effort: ASK_EFFORT.decides,
        replySchema: REWRITE_SCHEMA,
        noAnswer: "no model rewrote the goal",
        signal: this.controller.signal,
        live: () => this.live(),
        timeoutMs: this.deps.askMs,
        tag: { job: appJob(app), stage: "rewrite" },
      },
    );
    this.live();
    if ("why" in answer) throw new Error(answer.why);
    if ("question" in answer.result) {
      this.ask(app, answer.result.question, { kind: "charter", blocking: true, issue: goal.issue });
      return;
    }
    await this.gh(
      ["issue", "edit", String(goal.issue), "--repo", app.repo ?? "", "--body-file", "-"],
      app.folder,
      replaceGoal(body, cleanDraft(answer.result.goal)),
    );
    // Without a new size, it keeps the one it had.
    if (answer.result.size) goal.size = answer.result.size;
    goal.tries += 1;
    goal.handback = null;
    goal.answered = false;
    this.say(app, `${answer.label} rewrote #${goal.issue}'s goal. Building it again`);
  }

  private async commitLeftovers(folder: string, text: string): Promise<void> {
    // Asks for untracked files, so a status.showUntrackedFiles setting of yours can't hide new ones.
    const left = await this.git(["status", "--porcelain", "--untracked-files=normal"], folder);
    if (!left.trim()) return;
    await this.git(["add", "--all"], folder);
    await this.git(["commit", "-m", text], folder);
  }

  /** git keeps GitHub tokens, which a credential helper such as gh's may push with. */
  private gitEnv(): Env {
    return {
      ...withoutSecrets(this.deps.env ?? process.env, { keepGithubTokens: true }),
      GIT_TERMINAL_PROMPT: "0",
    };
  }

  private git(args: string[], cwd: string): Promise<string> {
    this.live();
    return this.deps.exec("git", args, { cwd, env: this.gitEnv() });
  }

  private gh(args: string[], cwd: string, input?: string): Promise<string> {
    this.live();
    const env = {
      ...withoutSecrets(this.deps.env ?? process.env, { keepGithubTokens: true }),
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
    };
    return this.deps.exec("gh", args, { cwd, env, input });
  }
}
