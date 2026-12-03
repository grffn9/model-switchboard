import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { withoutSecrets } from "model-backends";
import { askModels, jsonIn, message, runAgentTurn } from "./agents.ts";
import type { Autopilot } from "./autopilot.ts";
import {
  cleanDraft,
  goalOf,
  headingLevels,
  replaceGoal,
  slugify,
  taggedReply,
} from "./autopilot.ts";
import type { Exec, RunCheck } from "./commands.ts";
import type { Engine } from "./engine.ts";
import type { SessionStore } from "./sessions.ts";
import type { AppsConfig, AutopilotRepo } from "./types.ts";

type Env = Record<string, string | undefined>;

/**
 * Where an app is in its build: making its repo, setting it up, checking the whole app, picking
 * the next goal, building it, or deciding how a goal that came back goes on.
 */
export type AppStep = "create" | "scaffold" | "check" | "plan" | "build" | "answer" | "done";

const STEP_NAMES: Record<AppStep, string> = {
  create: "repo",
  scaffold: "setup",
  check: "app check",
  plan: "planning",
  build: "build",
  answer: "goal rewrite",
  done: "done",
};

/** One goal the orchestrator filed as an issue in the app's repo. */
export interface AppGoal {
  issue: number;
  title: string;
  url: string;
  /** Builds and rewrites so far, toward the goal tries the config allows. */
  tries: number;
  /** "closed" when its issue was closed without the orchestrator seeing it merge. */
  state: "building" | "merged" | "closed";
}

/**
 * Something only you can settle. A charter question's answer is added to the charter; the others
 * only let the app go on.
 */
export interface AppQuestion {
  id: string;
  text: string;
  kind: "charter" | "retry" | "goals";
  /** Whether the app waits for the answer, or goes on with other work meanwhile. */
  blocking: boolean;
  /** The goal it's about, whose tries start over once you answer. */
  issue: number | null;
  answered: boolean;
  askedAt: number;
}

export interface App {
  id: string;
  name: string;
  /** The app repo's main checkout. Builds run in worktrees made from it. */
  folder: string;
  /** `owner/name` on GitHub once the repo exists. */
  repo: string | null;
  url: string | null;
  base: string;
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
  /** Why the current goal came back, for its rewrite. */
  handback: string | null;
  /** Failures of the current step in a row: retried with a wait, then asked about. */
  failures: number;
  /** When the step may next run, after a failure or while builds are full. */
  retryAt: number;
  sessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AppsView {
  folder: string;
  apps: App[];
}

export class AppError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: 400 | 404 | 409, text: string) {
    super(text);
    this.name = "AppError";
    this.status = status;
  }
}

export interface OrchestratorDeps {
  config: AppsConfig;
  engine: Pick<Engine, "route" | "run" | "status">;
  sessions: Pick<SessionStore, "create" | "send" | "follow" | "get" | "hold" | "seal">;
  autopilot: Pick<Autopilot, "buildIssue">;
  /** Runs git and gh. */
  exec: Exec;
  runCheck: RunCheck;
  /** Where apps are kept; null keeps them in memory. */
  file: string | null;
  /** Where the throwaway checkouts that check a whole app go. */
  worktrees: string;
  env?: Env;
  now?: () => number;
  /** How often waiting apps are looked at again. */
  tickMs?: number;
  /** How long one model may take over a plan, a goal rewrite or a judgement of the app. */
  askMs?: number;
}

/** The folder builds may never change: the acceptance tests the setup wrote from the charter. */
export const LOCKED = "acceptance/";
/** Also locked: the app file, which names the command that runs the acceptance tests. */
const LOCKED_SETUP = ".switchboard/";
const CHARTER = "CHARTER.md";
const APP_FILE = path.join(".switchboard", "app.json");
const MAX_FAILURES = 3;
const MAX_NAME = 60;
const MAX_CHARTER = 50_000;
const MAX_FINDINGS = 6_000;
const MAX_FILES = 400;
/** How long an app waits for a free build slot before trying again. */
const BUSY_WAIT_MS = 2 * 60_000;

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

/** The repo's files, one per line, cut to a length a prompt can take. */
function fileList(names: string): string {
  const files = names.split(/\r?\n/).filter(Boolean);
  if (!files.length) return "(none yet)";
  const shown = files.slice(0, MAX_FILES).join("\n");
  return files.length > MAX_FILES ? `${shown}\n… and ${files.length - MAX_FILES} more` : shown;
}

function goalLines(goals: AppGoal[]): string {
  if (!goals.length) return "None yet.";
  const states = { merged: "merged", building: "in progress", closed: "closed unmerged" };
  return goals.map((goal) => `- #${goal.issue} ${goal.title} (${states[goal.state]})`).join("\n");
}

/** What the setup agent asks, when it can't set the repo up without the charter's author. */
export function charterQuestion(reply: string): string | null {
  return taggedReply(reply, "CHARTER QUESTION:");
}

/** What the agent that sets up a new app's repo is asked to do. */
export function scaffoldPrompt(name: string): string {
  return [
    `Set up this repo for ${name}, the app its ${CHARTER} describes, so that other AI agents can build it one goal at a time with no one watching. You're in the repo's main checkout. It may already be partly set up: finish what's missing.`,
    "",
    "1. Choose the stack the charter asks for, or a plain, widely used one that fits it. Add the project skeleton and a unit test runner.",
    "2. Add AGENTS.md: how to install, run, test, lint and typecheck, with the charter's non-goals and constraints as rules for agents.",
    `3. Write the acceptance tests under ${LOCKED}: executable end-to-end tests of what the charter says done means, all run by one command. They fail until the app is built, which is expected. Later builds can't change them, so test what a user of the app would see, not internal names.`,
    `4. Write ${APP_FILE.replaceAll("\\", "/")} as {"checks": [...], "acceptance": "..."}. "checks" are the commands every build must pass, in order, such as install, unit tests, lint and typecheck, but not the acceptance tests. "acceptance" is the one command that runs the acceptance tests, naming the ${LOCKED} folder itself (such as \`node --test ${LOCKED}\`), not a package script a later build could change.`,
    "5. Make sure the checks pass on the skeleton, and commit in small steps. Don't push.",
    "",
    "Never spend money, create accounts or API keys, deploy or publish anything. If the app can't be set up without a decision only the charter's author can make, reply with only a line that starts CHARTER QUESTION: and asks it. Otherwise reply with a short summary of the setup.",
  ].join("\n");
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

const NO_HARM =
  "Never plan anything that needs money spent, an account or API key created, anything deployed or published, or a legal decision: ask the author instead.";

/** What the planner is asked: the next goal toward the charter, and any questions for you. */
export function planPrompt(input: {
  name: string;
  charter: string;
  goals: AppGoal[];
  findings: string | null;
  files: string;
  /** Questions already put to the author and not answered yet, so they aren't asked again. */
  waiting?: string[];
}): string {
  return [
    `You are planning the build of ${input.name} from its charter. AI agents build it one goal at a time: each goal becomes a GitHub issue, an agent works on it in its own branch until the repo's checks pass and a model from another company confirms every point of the goal, and then it merges. Pick the next goal.`,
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
    "The files on the main branch:",
    "",
    fileList(input.files),
    "",
    `Pick the one goal that moves the app furthest toward passing its acceptance tests and meeting its charter, sized for one pull request a single agent can finish: one feature or fix, never the whole app. Don't repeat a merged goal; build on it. The acceptance tests under ${LOCKED} are locked, so no goal may change them. ${NO_HARM}`,
    "",
    'Reply with only a JSON object: {"title": "...", "goal": "...", "questions": ["..."]}',
    '- "title": the issue title, in the imperative, under 80 characters.',
    '- "goal": Markdown with one sentence on the end state, then "Done when:" and 2 to 7 points a reviewer can confirm from the diff and the check results, then "Out of scope:".',
    '- "questions": decisions only the author can make that the charter leaves open, one question each. Leave it empty when there are none.',
    'Leave out "title" and "goal" only when no useful goal can start until the author answers.',
  ].join("\n");
}

export interface Plan {
  goal: { title: string; text: string } | null;
  questions: string[];
}

/** The planner's reply, or null when it gives neither a goal nor a question. */
export function parsePlan(text: string): Plan | null {
  const data = jsonIn(text);
  if (!data) return null;
  const questions = Array.isArray(data.questions)
    ? data.questions.filter((entry): entry is string => typeof entry === "string" && !!entry.trim())
    : [];
  const title = typeof data.title === "string" ? data.title.replace(/\s+/g, " ").trim() : "";
  const goal = typeof data.goal === "string" ? data.goal.trim() : "";
  const plan: Plan = {
    goal: title && goal ? { title: title.slice(0, 120), text: goal } : null,
    questions: questions.map((entry) => entry.trim()),
  };
  return plan.goal || plan.questions.length ? plan : null;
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
    'Reply with only a JSON object: {"goal": "..."} or {"question": "..."}.',
  ].join("\n");
}

/** The rewritten goal, or the question for you, or null when the reply has neither. */
export function parseRewrite(text: string): { goal: string } | { question: string } | null {
  const data = jsonIn(text);
  if (typeof data?.goal === "string" && data.goal.trim()) return { goal: data.goal.trim() };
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
    "The files on the main branch:",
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

/** The charter with your answers added under a Decisions heading. */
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

/**
 * Builds apps from a charter you write, with you out of the loop. For each app it makes a repo,
 * has an agent set it up with acceptance tests drawn from the charter, then repeats: check the
 * whole app, plan the next goal, file it as an issue and have autopilot build it to a merged pull
 * request, until the acceptance tests pass and a model judges the charter met. A goal that comes
 * back is rewritten from the charter. Only what the charter can't settle, and failures it can't
 * get past, come to you, and the app keeps going on other work where it can.
 *
 * Each step is a deterministic piece of work with a model's judgement at a named point, saved
 * after every change, so a restart picks the app up at the same step.
 */
export class Orchestrator {
  private readonly deps: OrchestratorDeps;
  private apps: App[];
  private readonly running = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly controller = new AbortController();

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.apps = this.load();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private load(): App[] {
    if (!this.deps.file) return [];
    try {
      const data = JSON.parse(readFileSync(this.deps.file, "utf8")) as { apps?: App[] };
      return Array.isArray(data.apps) ? data.apps : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    if (!this.deps.file) return;
    try {
      mkdirSync(path.dirname(this.deps.file), { recursive: true });
      const temporary = `${this.deps.file}.tmp`;
      writeFileSync(temporary, JSON.stringify({ apps: this.apps }));
      renameSync(temporary, this.deps.file);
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
    return { folder: this.deps.config.folder, apps: structuredClone(this.apps) };
  }

  private find(id: string): App {
    const app = this.apps.find((entry) => entry.id === id);
    if (!app) throw new AppError(404, "No app with that id");
    return app;
  }

  /**
   * Starts a new app from your charter: a folder for its repo under the apps folder, with the
   * charter in it, and nothing else until the first step runs.
   */
  create(input: { name: unknown; charter: unknown }): AppsView {
    const name = typeof input.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
    const charter = typeof input.charter === "string" ? input.charter.trim() : "";
    if (!name || name.length > MAX_NAME) {
      throw new AppError(400, `Give the app a name of 1 to ${MAX_NAME} characters`);
    }
    if (!charter) throw new AppError(400, "Write the app's charter");
    if (charter.length > MAX_CHARTER) {
      throw new AppError(
        400,
        `Keep the charter under ${MAX_CHARTER.toLocaleString("en")} characters`,
      );
    }
    const id = slugify(name);
    const folder = path.join(this.deps.config.folder, id);
    if (this.apps.some((app) => app.id === id) || existsSync(folder)) {
      throw new AppError(409, `There is already a folder or app called ${id}`);
    }
    mkdirSync(folder, { recursive: true });
    // The charter lives in the app's repo, not in the dashboard's files.
    writeFileSync(path.join(folder, CHARTER), `# ${name}\n\n${charter}\n`);
    const now = this.now();
    this.apps.unshift({
      id,
      name,
      folder,
      repo: null,
      url: null,
      base: "main",
      step: "create",
      paused: false,
      note: "Making the repo",
      checks: [],
      acceptance: null,
      goals: [],
      maxGoals: this.deps.config.maxGoals,
      questions: [],
      decisions: [],
      findings: null,
      handback: null,
      failures: 0,
      retryAt: 0,
      sessionId: null,
      createdAt: now,
      updatedAt: now,
    });
    this.save();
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
    if (question.kind === "charter") app.decisions.push({ question: question.text, answer });
    if (question.kind === "goals") app.maxGoals += this.deps.config.maxGoals;
    const goal = app.goals.find((entry) => entry.issue === question.issue);
    if (goal) goal.tries = 0;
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
    if (this.running.has(app.id)) {
      throw new AppError(409, "A step is running: pause the app and remove it once it stops");
    }
    this.apps = this.apps.filter((entry) => entry !== app);
    this.save();
    return this.view();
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

  /** Whether a question the app can't go on without is still open. */
  private blocked(app: App): boolean {
    return app.questions.some((question) => question.blocking && !question.answered);
  }

  /** Looks at every app now rather than on the next interval, such as once a wait is over. */
  wake(): void {
    this.tick();
  }

  /** Runs the next step of every app that can go on now. */
  private tick(): void {
    if (this.stopping) return;
    for (const app of this.apps) {
      if (this.running.has(app.id) || app.paused) continue;
      // A finished app still writes in answers you gave after it was done.
      if (app.step === "done" && !app.decisions.length) continue;
      if (this.blocked(app) || app.retryAt > this.now()) continue;
      const work = this.advance(app).finally(() => {
        this.running.delete(app.id);
        // Straight on to the next step, unless this one is waiting.
        if (!this.stopping && app.retryAt <= this.now()) this.tick();
      });
      this.running.set(app.id, work);
    }
  }

  private async advance(app: App): Promise<void> {
    try {
      const changed = app.step !== "create" && (await this.syncCharter(app));
      this.live();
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
      if (app.step === "create") await this.createRepo(app);
      else if (app.step === "scaffold") await this.scaffold(app);
      else if (app.step === "check") await this.check(app);
      else if (app.step === "plan") await this.plan(app);
      else if (app.step === "build") await this.build(app);
      else if (app.step === "answer") await this.rewrite(app);
    } catch (error) {
      if (this.stopping) return;
      const failures = app.failures + 1;
      const why = `The ${STEP_NAMES[app.step]} step failed: ${message(error)}`;
      if (failures < MAX_FAILURES) {
        const wait = 2 ** failures;
        this.update(app, {
          failures,
          retryAt: this.now() + wait * 60_000,
          note: `${why}. Trying again in ${wait} minutes.`,
        });
        return;
      }
      this.update(app, { failures: 0 });
      this.ask(app, `${why}, ${failures} times in a row. Answer to try again.`, {
        kind: "retry",
        blocking: true,
      });
    }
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
   * The charter as it is on GitHub's main branch, where builds merge and where you may edit it,
   * whatever the app's own checkout has checked out.
   */
  private charterText(app: App): Promise<string> {
    return this.git(["show", `origin/${app.base}:${CHARTER}`], app.folder);
  }

  /**
   * Fetches from GitHub, then writes your answers into the charter and pushes them, from a
   * throwaway checkout of the main branch, so nothing else in the app's checkout goes with them.
   * An answer already in the charter, such as after a restart mid-push, isn't added twice.
   */
  private async syncCharter(app: App): Promise<boolean> {
    await this.git(["fetch", "origin", "--prune"], app.folder);
    if (!app.decisions.length) return false;
    const decisions = [...app.decisions];
    const charter = await this.charterText(app);
    const fresh = decisions.filter((decision) => !charter.includes(decisionLine(decision)));
    if (fresh.length) {
      const tree = await this.scratchTree(app, "charter");
      try {
        writeFileSync(path.join(tree, CHARTER), withDecisions(charter, fresh));
        await this.git(["add", CHARTER], tree);
        await this.git(["commit", "-m", "Add your answers to the charter"], tree);
        await this.git(["push", "origin", `HEAD:refs/heads/${app.base}`], tree);
      } finally {
        await this.dropTree(app, tree);
      }
      await this.git(["fetch", "origin", "--prune"], app.folder);
    }
    this.update(app, { decisions: app.decisions.slice(decisions.length) });
    return fresh.length > 0;
  }

  /** A detached checkout of the main branch, under the worktrees folder, for one job. */
  private async scratchTree(app: App, job: string): Promise<string> {
    mkdirSync(this.deps.worktrees, { recursive: true });
    // Ones a shutdown left behind go first, node_modules and all.
    for (const entry of readdirSync(this.deps.worktrees)) {
      if (entry.startsWith(`${app.id}-${job}-`)) {
        await this.dropTree(app, path.join(this.deps.worktrees, entry));
      }
    }
    const tree = path.join(this.deps.worktrees, `${app.id}-${job}-${this.now().toString(36)}`);
    await this.git(["worktree", "prune"], app.folder);
    await this.git(["worktree", "add", "--detach", tree, `origin/${app.base}`], app.folder);
    return tree;
  }

  /**
   * Removes a scratch checkout, also while shutting down, so none is left on disk. Nothing in it
   * is kept: it was made from the main branch, and anything worth keeping was pushed.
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
    if ((await this.git(["status", "--porcelain"], folder)).trim()) {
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
    const data = JSON.parse(
      await this.gh(["repo", "view", "--json", "nameWithOwner,url,defaultBranchRef"], folder),
    ) as { nameWithOwner?: string; url?: string; defaultBranchRef?: { name?: string } | null };
    if (!data.nameWithOwner) throw new Error("gh could not tell which GitHub repo was made");
    this.update(app, {
      repo: data.nameWithOwner,
      url: data.url ?? null,
      base: data.defaultBranchRef?.name || "main",
      step: "scaffold",
      failures: 0,
      note: "An agent is setting up the repo and its acceptance tests",
    });
  }

  /**
   * Has an agent set up the repo from the charter: the stack, AGENTS.md, acceptance tests and the
   * app file naming the checks. Its work goes straight to the main branch, since nothing else
   * builds in the repo yet.
   */
  private async scaffold(app: App): Promise<void> {
    // An earlier try's session, such as one a restart cut short, can't be sent to again.
    if (app.sessionId) {
      this.deps.sessions.seal(app.sessionId, `An earlier setup of ${app.name}, now read-only.`);
    }
    const session = this.deps.sessions.create(app.folder, {
      group: app.folder,
      title: `${app.name}: setup`,
    });
    const key = this.deps.sessions.hold(
      session.id,
      `The app orchestrator is setting up ${app.name} here. Sending is off while it works.`,
    );
    this.update(app, { sessionId: session.id });
    try {
      // The setup works in the app's checkout and pushes it, so it must be the main branch, up to
      // date with any charter edits on GitHub.
      await this.onBase(app);
      await this.git(["merge", "--ff-only", `origin/${app.base}`], app.folder);
      let prompt = scaffoldPrompt(app.name);
      for (let round = 0; ; round += 1) {
        const run = await runAgentTurn(this.deps.sessions, session.id, key, prompt);
        this.live();
        if (run.stopped) throw new Error("the setup agent was stopped");
        if (run.error) throw new Error(`the setup agent's run failed: ${run.error}`);
        const question = charterQuestion(run.reply);
        if (question) {
          // Pushed now, so nothing waits only in this checkout while you answer.
          await this.onBase(app);
          await this.commitLeftovers(app.folder, "Save the setup so far");
          await this.git(["push", "origin", `HEAD:refs/heads/${app.base}`], app.folder);
          this.ask(app, question, { kind: "charter", blocking: true });
          return;
        }
        const setup = readAppFile(app.folder);
        if (typeof setup === "string") {
          if (round >= 1) throw new Error(`${APP_FILE} ${setup}`);
          prompt = `${APP_FILE.replaceAll("\\", "/")} ${setup}. Fix it and commit, then reply again.`;
          continue;
        }
        await this.onBase(app);
        await this.commitLeftovers(app.folder, "Finish the setup");
        await this.git(["push", "origin", `HEAD:refs/heads/${app.base}`], app.folder);
        this.update(app, {
          checks: setup.checks,
          acceptance: setup.acceptance,
          step: "check",
          failures: 0,
          note: "Set up. Checking the app",
        });
        return;
      }
    } finally {
      this.deps.sessions.seal(
        session.id,
        `The app orchestrator's setup of ${app.name} is over, so this session is read-only.`,
      );
    }
  }

  /**
   * Checks the whole app on its main branch in a throwaway checkout: the build checks, then the
   * acceptance tests, then, once they pass, a model's judgement against the charter.
   */
  private async check(app: App): Promise<void> {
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
        const how =
          outcome.code === null ? "didn't finish" : `failed with exit code ${outcome.code}`;
        const acceptance = command === app.acceptance;
        this.update(app, {
          step: "plan",
          failures: 0,
          findings: `\`${command}\` ${how}. The end of its output:\n\n${tail(outcome.output.trim(), MAX_FINDINGS)}`,
          note: acceptance
            ? "The acceptance tests don't pass yet. Planning the next goal"
            : `\`${command}\` fails on ${app.base}. Planning a fix`,
        });
        return;
      }
      const files = await this.git(["ls-files"], tree);
      const answer = await askModels(
        this.deps.engine,
        appCheckPrompt({ charter: await this.charterText(app), goals: app.goals, output, files }),
        {
          accept: parseAppVerdict,
          noAnswer: "no model gave a verdict",
          signal: this.controller.signal,
          live: () => this.live(),
          timeoutMs: this.deps.askMs,
        },
      );
      this.live();
      if ("why" in answer) throw new Error(`the acceptance tests pass, but ${answer.why}`);
      if (answer.result.done) {
        this.update(app, {
          step: "done",
          failures: 0,
          findings: null,
          note: `Done: the acceptance tests pass, and ${answer.label} judged that the app meets its charter.`,
        });
        return;
      }
      this.update(app, {
        step: "plan",
        failures: 0,
        findings: `The acceptance tests pass, but ${answer.label} judged that the app doesn't meet its charter yet:\n\n${tail(answer.result.findings, MAX_FINDINGS)}`,
        note: "The acceptance tests pass, but the charter isn't met yet. Planning the next goal",
      });
    } finally {
      await this.dropTree(app, tree);
    }
  }

  /** Has a model pick the next goal from the charter, and files it as an issue in the repo. */
  private async plan(app: App): Promise<void> {
    if (app.goals.length >= app.maxGoals) {
      this.ask(
        app,
        `${app.name} has filed ${app.goals.length} goals, all the config allows, without meeting its charter. Answer to allow ${this.deps.config.maxGoals} more.`,
        { kind: "goals", blocking: true },
      );
      return;
    }
    const files = await this.git(
      ["ls-tree", "-r", "--name-only", `origin/${app.base}`],
      app.folder,
    );
    const answer = await askModels(
      this.deps.engine,
      planPrompt({
        name: app.name,
        charter: await this.charterText(app),
        goals: app.goals,
        findings: app.findings,
        files,
        waiting: app.questions.filter((question) => !question.answered).map((q) => q.text),
      }),
      {
        accept: parsePlan,
        noAnswer: "no model gave a plan",
        signal: this.controller.signal,
        live: () => this.live(),
        timeoutMs: this.deps.askMs,
      },
    );
    this.live();
    if ("why" in answer) throw new Error(answer.why);
    const { goal: planned, questions } = answer.result;
    const goal =
      planned && cleanDraft(planned.text) ? { ...planned, text: cleanDraft(planned.text) } : null;
    // A question you've been asked before isn't asked again.
    const asked = new Set(app.questions.map((question) => question.text.toLowerCase()));
    const fresh = questions.filter((question) => !asked.has(question.toLowerCase()));
    for (const question of fresh) this.ask(app, question, { kind: "charter", blocking: !goal });
    if (!goal) {
      // Nothing to build and nothing new to ask: whatever it would ask is already waiting on you.
      if (!this.blocked(app))
        throw new Error("the plan has no goal, and only questions already asked");
      return;
    }
    const body = [
      `Planned by Model Switchboard toward the charter of ${app.name}, as one goal a single build can meet.`,
      "",
      "## Goal",
      "",
      goal.text,
      "",
    ].join("\n");
    const created = await this.gh(
      ["issue", "create", "--repo", app.repo ?? "", "--title", goal.title, "--body-file", "-"],
      app.folder,
      body,
    );
    const url = created.match(/https:\/\/\S+\/issues\/(\d+)/);
    if (!url) throw new Error(`gh didn't say which issue it made: ${created.trim()}`);
    app.goals.push({
      issue: Number(url[1]),
      title: goal.title,
      url: url[0],
      tries: 0,
      state: "building",
    });
    this.update(app, {
      step: "build",
      failures: 0,
      handback: null,
      note: `Building #${url[1]} ${goal.title}`,
    });
  }

  private current(app: App): AppGoal {
    const goal = app.goals.findLast((entry) => entry.state === "building");
    if (!goal) throw new Error("there is no goal in progress");
    return goal;
  }

  /**
   * Has autopilot build the current goal to a merged pull request. A goal that comes back goes
   * to a rewrite; a build that fails for another reason is tried again, then asked about.
   */
  private async build(app: App): Promise<void> {
    const goal = this.current(app);
    const issue = JSON.parse(
      await this.gh(
        ["issue", "view", String(goal.issue), "--repo", app.repo ?? "", "--json", "state"],
        app.folder,
      ),
    ) as { state?: string };
    if (issue.state?.toUpperCase() === "CLOSED") {
      // Closed without the orchestrator seeing it merge, such as by hand or across a restart: the
      // next check shows what is on the main branch, and the plan goes on from there.
      goal.state = "closed";
      this.update(app, {
        step: "check",
        failures: 0,
        note: `#${goal.issue} was closed. Checking the app`,
      });
      return;
    }
    const repo: AutopilotRepo = {
      folder: app.folder,
      checks: app.checks,
      locked: [LOCKED, LOCKED_SETUP],
      autoMerge: true,
    };
    const build = await this.deps.autopilot.buildIssue(repo, goal.issue);
    this.live();
    if (!build) {
      this.update(app, {
        retryAt: this.now() + BUSY_WAIT_MS,
        note: `#${goal.issue} waits for a free build slot: autopilot is paused or at its caps.`,
      });
      return;
    }
    if (build.state === "merged") {
      goal.state = "merged";
      this.update(app, {
        step: "check",
        failures: 0,
        note: `Merged #${goal.issue} ${goal.title}. Checking the app`,
      });
      return;
    }
    if (build.state === "refine-goal") {
      this.update(app, {
        step: "answer",
        failures: 0,
        handback: build.handback ?? build.note,
        note: `#${goal.issue}'s goal came back. Rewriting it from the charter`,
      });
      return;
    }
    goal.tries += 1;
    if (goal.tries < this.deps.config.goalTries) {
      this.update(app, {
        retryAt: this.now() + BUSY_WAIT_MS,
        note: `#${goal.issue}'s build stopped: ${build.note} Trying again.`,
      });
      return;
    }
    this.ask(
      app,
      `#${goal.issue} ${goal.title} didn't build after ${goal.tries} tries. The last one stopped: ${build.note} Answer to try again.`,
      { kind: "retry", blocking: true, issue: goal.issue },
    );
  }

  /** Rewrites a goal that came back, from the charter, or asks you what the charter can't say. */
  private async rewrite(app: App): Promise<void> {
    const goal = this.current(app);
    const reason = app.handback ?? "The build didn't say why.";
    if (goal.tries >= this.deps.config.goalTries) {
      // The question goes into the charter with your answer, so it holds no build output; the
      // reason is in the note and on the issue.
      this.ask(
        app,
        `How should #${goal.issue} ${goal.title} go on? Its goal came back ${goal.tries} times.`,
        { kind: "charter", blocking: true, issue: goal.issue },
      );
      this.update(app, {
        note: `Waiting for you on #${goal.issue}. The last build said: ${reason}`,
      });
      return;
    }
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
        noAnswer: "no model rewrote the goal",
        signal: this.controller.signal,
        live: () => this.live(),
        timeoutMs: this.deps.askMs,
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
    goal.tries += 1;
    this.update(app, {
      step: "build",
      failures: 0,
      note: `${answer.label} rewrote #${goal.issue}'s goal. Building it again`,
    });
  }

  private async commitLeftovers(folder: string, text: string): Promise<void> {
    if (!(await this.git(["status", "--porcelain"], folder)).trim()) return;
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
