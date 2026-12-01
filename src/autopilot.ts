import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withoutSecrets } from "model-backends";
import type { Exec, RunCheck } from "./commands.ts";
import type { Engine } from "./engine.ts";
import { folderName } from "./folders.ts";
import type { SessionStore } from "./sessions.ts";
import type { AutopilotConfig, AutopilotRepo, ChatMessage } from "./types.ts";

type Env = Record<string, string | undefined>;

/** The labels that move an issue through autopilot, created in a repo the first time. */
export const LABELS = {
  ready: {
    name: "autopilot: ready",
    color: "0e8a16",
    description: "Autopilot may build this issue",
  },
  building: {
    name: "autopilot: building",
    color: "fbca04",
    description: "Autopilot is building this issue",
  },
  prOpen: {
    name: "autopilot: pr-open",
    color: "0075ca",
    description: "Autopilot opened a pull request for this issue",
  },
  needsYou: {
    name: "autopilot: needs-you",
    color: "d93f0b",
    description: "Autopilot stopped and needs you to look",
  },
} as const;

export type BuildState =
  | "building"
  | "checking"
  | "reviewing"
  | "fixing"
  | "opening"
  | "pr-open"
  | "needs-you"
  | "skipped";

const ACTIVE: BuildState[] = ["building", "checking", "reviewing", "fixing", "opening"];

/** One issue autopilot took up, as the panel shows it. */
export interface Build {
  /** `owner/name#number`. */
  id: string;
  repo: string;
  /** The repo's main checkout. */
  folder: string;
  issue: number;
  title: string;
  url: string;
  state: BuildState;
  branch: string;
  worktree: string;
  sessionId: string | null;
  prUrl: string | null;
  /** What is happening now, or why the build stopped. */
  note: string;
  /** Fix rounds used so far. */
  round: number;
  /** The models that worked on it, by label. */
  models: string[];
  startedAt: number;
  updatedAt: number;
}

export interface CheckResult {
  command: string;
  status: "passed" | "failed" | "skipped";
  code: number | null;
  output: string;
}

export interface Review {
  /** "none" when no model from another maker could review it. */
  verdict: "approve" | "changes" | "none";
  reviewer: string | null;
  /** The reviewer's findings, or why there was no review. */
  findings: string;
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
}

interface RepoInfo {
  /** `owner/name`. */
  name: string;
  /** The default branch, which builds start from and PRs target. */
  base: string;
}

interface Saved {
  paused: boolean;
  /** When each build started, for the daily cap. */
  started: number[];
  builds: Build[];
}

export interface AutopilotView {
  enabled: boolean;
  paused: boolean;
  checking: boolean;
  lastPollAt: number | null;
  error: string | null;
  repos: string[];
  running: number;
  maxRunning: number;
  startedToday: number;
  maxPerDay: number;
  builds: Build[];
}

interface AgentRun {
  reply: string;
  error: string | null;
  stopped: boolean;
  backends: string[];
}

interface Outcome {
  stopped: boolean;
  /** Why the build isn't ready to merge, or null when checks pass and the review approved. */
  failure: string | null;
  description: string;
  checks: CheckResult[];
  review: Review | null;
  rounds: number;
}

export interface AutopilotDeps {
  config: AutopilotConfig;
  sessions: Pick<SessionStore, "create" | "send" | "follow" | "get">;
  engine: Pick<Engine, "route" | "run" | "status">;
  /** Runs git and gh. */
  exec: Exec;
  runCheck: RunCheck;
  /** Where builds, the pause switch and start times are kept; null keeps them in memory. */
  file: string | null;
  /** Where build worktrees go, outside every repo's own folder. */
  worktrees: string;
  env?: Env;
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60_000;
/** Finished builds the panel keeps listing. */
const MAX_KEPT = 30;
/** Bigger diffs are left unreviewed rather than cut, since a partial review could approve. */
const MAX_REVIEW_DIFF = 200_000;
/** Reviewers tried before the build is left unreviewed. */
const MAX_REVIEWERS = 3;
const MAX_OUTPUT_IN_PR = 3_000;
const MAX_OUTPUT_IN_PROMPT = 8_000;
const MAX_BODY = 60_000;
const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$/i;

/** Which company made a model, read from its id, so a review can come from somewhere else. */
const MAKERS: [RegExp, string][] = [
  [/claude|fable|opus|sonnet|haiku/i, "Anthropic"],
  [/gpt|codex|(^|\/)o\d/i, "OpenAI"],
  [/gemini|gemma/i, "Google"],
  [/grok/i, "xAI"],
  [/mistral|codestral|devstral|magistral/i, "Mistral"],
  [/deepseek/i, "DeepSeek"],
  [/llama/i, "Meta"],
  [/qwen/i, "Qwen"],
  [/kimi|moonshot/i, "Moonshot"],
  [/(^|\/)mai-|microsoft\//i, "Microsoft"],
];

/** A model's maker, or the model id itself when it isn't one we know, so it matches only itself. */
export function modelMaker(model: string): string {
  return MAKERS.find(([pattern]) => pattern.test(model))?.[1] ?? model.toLowerCase();
}

/** The part of a branch name that comes from the issue's title. */
export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    // Accents come apart from their letters, and are dropped.
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || "issue";
}

/** A code fence longer than any run of backticks in `text`, so the text can't close it. */
function fence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

function fenced(text: string, language = ""): string {
  const marks = fence(text);
  return `${marks}${language}\n${text.trimEnd()}\n${marks}`;
}

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quoted(commands: string[]): string {
  return commands.map((command) => `\`${command}\``).join(", ");
}

/** What the building agent is asked to do. */
export function buildPrompt(input: {
  repo: string;
  issue: Issue;
  branch: string;
  base: string;
  checks: string[];
}): string {
  const { repo, issue, branch, base, checks } = input;
  return [
    `Work on GitHub issue #${issue.number} in ${repo} until it is done. You are in a git worktree on branch ${branch}, made from ${base}. No one is watching, so make the decisions yourself instead of asking questions.`,
    "",
    `Issue #${issue.number}: ${issue.title}`,
    "",
    issue.body.trim() || "(The issue has no description.)",
    "",
    "How to work:",
    "- Work only in this folder, and follow the repo's AGENTS.md or CLAUDE.md if it has one.",
    "- Commit in small, logical steps with clear messages. Don't push and don't open a pull request: Model Switchboard does that once the checks pass and a model from another company has reviewed the diff.",
    checks.length
      ? `- The checks are ${quoted(checks)}. Run them yourself before you finish.`
      : "- The repo has no checks set up here, so test your change yourself.",
    "- Never weaken, skip or delete existing tests to get the checks to pass.",
    `- When you are done, reply with only the pull request description. Follow the repo's pull request template if it has one (such as .github/pull_request_template.md), and include "Closes #${issue.number}".`,
  ].join("\n");
}

/** Sends a failed check back to the agent. */
export function fixChecksPrompt(check: CheckResult): string {
  const how = check.code === null ? "could not finish" : `failed with exit code ${check.code}`;
  return [
    `The check \`${check.command}\` ${how}. Fix the cause and commit, then reply again with only the full pull request description. Don't weaken, skip or delete tests to get it to pass.`,
    "",
    "The end of its output:",
    "",
    fenced(tail(check.output, MAX_OUTPUT_IN_PROMPT) || "(no output)"),
  ].join("\n");
}

/** Sends review findings back to the agent. */
export function fixReviewPrompt(review: Review): string {
  return [
    `${review.reviewer ?? "A reviewer"} reviewed the diff and asked for changes. Fix the real problems and commit, then reply again with only the full pull request description, saying which findings you didn't act on and why.`,
    "",
    review.findings || "(No findings were given.)",
  ].join("\n");
}

/** What the reviewing model is asked. */
export function reviewPrompt(input: {
  repo: string;
  issue: Issue;
  checks: string[];
  diff: string;
}): string {
  const { repo, issue, checks, diff } = input;
  return [
    `Review a pull request that an AI agent made for GitHub issue #${issue.number} in ${repo}.${checks.length ? ` The repo's checks (${quoted(checks)}) pass.` : ""} Judge the diff against the issue: does it do what the issue asks, is it correct, and does it weaken, skip or delete tests to get the checks to pass? Ignore style and naming unless they cause a bug.`,
    "",
    "Start your answer with one line that is exactly VERDICT: APPROVE or VERDICT: CHANGES, then list your findings, most important first. Ask for changes only for real problems.",
    "",
    `Issue #${issue.number}: ${issue.title}`,
    "",
    issue.body.trim() || "(The issue has no description.)",
    "",
    "The diff:",
    "",
    fenced(diff, "diff"),
  ].join("\n");
}

/** A reviewer's verdict and findings, or null when it gave no verdict line. */
export function parseReview(
  text: string,
): { verdict: "approve" | "changes"; findings: string } | null {
  const match = /^[\s>*_#-]*VERDICT\s*:\s*[*_]*\s*(APPROVE|CHANGES)\b/im.exec(text);
  if (!match) return null;
  const rest = text.slice(match.index);
  const lineEnd = rest.indexOf("\n");
  return {
    verdict: (match[1] as string).toUpperCase() === "APPROVE" ? "approve" : "changes",
    findings: lineEnd === -1 ? "" : rest.slice(lineEnd + 1).trim(),
  };
}

/** Existing test files a diff changed, renamed or deleted, from `git diff --name-status`. */
export function testFileChanges(nameStatus: string): string[] {
  const changes: string[] = [];
  for (const line of nameStatus.split(/\r?\n/)) {
    const [status = "", from = "", to] = line.split("\t");
    const kind = status.charAt(0);
    if (!"MDR".includes(kind) || !kind || !TEST_FILE.test(from.replaceAll("\\", "/"))) continue;
    changes.push(to ? `${kind} ${from} → ${to}` : `${kind} ${from}`);
  }
  return changes;
}

const CHECK_LABELS = { passed: "Passed", failed: "Failed", skipped: "Not run" };

/** The pull request's description: the agent's, then what autopilot checked. */
export function prBody(input: {
  issue: number;
  description: string;
  checks: CheckResult[];
  review: Review | null;
  testChanges: string[];
  models: string[];
  rounds: number;
  fixRounds: number;
  failure: string | null;
}): string {
  const { issue, checks, review, testChanges, models, rounds, fixRounds, failure } = input;
  let description = input.description.trim() || "(The agent gave no description.)";
  const closes = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${issue}\\b`, "i");
  if (!closes.test(description)) description = `Closes #${issue}\n\n${description}`;
  if (description.length > MAX_BODY / 2) {
    description = `${description.slice(0, MAX_BODY / 2)}\n\n(The rest of the description was cut.)`;
  }

  const lines = [description, "", "---", "", "## Autopilot", ""];
  if (failure) lines.push(`**Needs you:** ${failure}`, "");
  lines.push(
    `Built by Model Switchboard autopilot with ${models.join(", ") || "an unknown model"}, using ${rounds} of ${fixRounds} fix rounds.`,
    "",
    "### Checks",
    "",
  );
  if (!checks.length) lines.push("None ran.");
  for (const check of checks) {
    const code = check.status === "failed" && check.code !== null ? ` (exit ${check.code})` : "";
    lines.push(`- ${CHECK_LABELS[check.status]}${code}: \`${check.command}\``);
    if (check.status !== "failed") continue;
    lines.push(
      "",
      "  <details><summary>The end of its output</summary>",
      "",
      fenced(tail(check.output, MAX_OUTPUT_IN_PR) || "(no output)")
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
      "",
      "  </details>",
    );
  }
  lines.push("", "### Review", "");
  if (!review) lines.push("Not reviewed.");
  else if (review.verdict === "none") lines.push(`Not reviewed: ${review.findings}`);
  else {
    const verdict = review.verdict === "approve" ? "Approved" : "Changes requested";
    lines.push(`**${verdict}** by ${review.reviewer}.`);
    if (review.findings) lines.push("", tail(review.findings, 10_000));
  }
  lines.push("", "### Existing tests changed", "");
  if (!testChanges.length) lines.push("None.");
  for (const change of testChanges) lines.push(`- \`${change}\``);
  return lines.join("\n").slice(0, MAX_BODY);
}

/**
 * Builds issues labelled `autopilot: ready` into pull requests. Each build is an ordinary agent
 * session in its own worktree; the dashboard then runs the repo's checks, has a model from another
 * maker review the diff, sends failures back to the agent, and opens the PR. It never merges.
 */
export class Autopilot {
  private readonly deps: AutopilotDeps;
  private readonly config: AutopilotConfig;
  private saved: Saved;
  /** Builds in progress, by id. */
  private readonly running = new Map<string, Promise<void>>();
  private readonly repos = new Map<string, RepoInfo>();
  private viewer: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling: Promise<void> | null = null;
  private lastPollAt: number | null = null;
  private error: string | null = null;
  private readonly controller = new AbortController();

  constructor(deps: AutopilotDeps) {
    this.deps = deps;
    this.config = deps.config;
    this.saved = this.load();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private load(): Saved {
    const empty: Saved = { paused: false, started: [], builds: [] };
    if (!this.deps.file) return empty;
    try {
      const data = JSON.parse(readFileSync(this.deps.file, "utf8")) as Partial<Saved>;
      return {
        paused: data.paused === true,
        started: Array.isArray(data.started) ? data.started.filter(Number.isFinite) : [],
        builds: Array.isArray(data.builds) ? data.builds : [],
      };
    } catch {
      return empty;
    }
  }

  private save(): void {
    const day = this.now() - DAY_MS;
    this.saved.started = this.saved.started.filter((time) => time > day);
    // Old entries drop off, but never one still in progress.
    this.saved.builds = this.saved.builds.filter(
      (build, index) => index < MAX_KEPT || ACTIVE.includes(build.state),
    );
    if (!this.deps.file) return;
    try {
      mkdirSync(path.dirname(this.deps.file), { recursive: true });
      const temporary = `${this.deps.file}.tmp`;
      writeFileSync(temporary, JSON.stringify(this.saved));
      renameSync(temporary, this.deps.file);
    } catch (error) {
      console.error("Could not save autopilot state:", error);
    }
  }

  private update(build: Build, changes: Partial<Build>): void {
    Object.assign(build, changes, { updatedAt: this.now() });
    this.save();
  }

  /** Hands back builds a restart cut short, then checks GitHub on the configured interval. */
  async start(): Promise<void> {
    if (!this.config.enabled) return;
    await this.recover();
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.config.pollMs);
    this.timer.unref();
  }

  /** Stops polling and any review in progress, for shutdown. Agent runs stop with their sessions. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.controller.abort();
  }

  /** Resolves once no build is in progress. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all(this.running.values());
  }

  view(): AutopilotView {
    return {
      enabled: this.config.enabled,
      paused: this.saved.paused,
      checking: this.polling !== null,
      lastPollAt: this.lastPollAt,
      error: this.error,
      repos: this.config.repos.map((repo) => folderName(repo.folder)),
      running: this.running.size,
      maxRunning: this.config.maxRunning,
      startedToday: this.startedToday(),
      maxPerDay: this.config.maxPerDay,
      builds: structuredClone(this.saved.builds),
    };
  }

  /** Pausing stops new builds from starting; those in progress finish. */
  setPaused(paused: boolean): AutopilotView {
    this.saved.paused = paused;
    this.save();
    return this.view();
  }

  private startedToday(): number {
    const day = this.now() - DAY_MS;
    return this.saved.started.filter((time) => time > day).length;
  }

  /** Checks every repo for ready issues and starts what the caps allow. One check at a time. */
  poll(): Promise<void> {
    if (!this.config.enabled || this.saved.paused) return Promise.resolve();
    this.polling ??= this.pollAll().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async pollAll(): Promise<void> {
    const errors: string[] = [];
    for (const repo of this.config.repos) {
      try {
        await this.pollRepo(repo);
      } catch (error) {
        errors.push(`${folderName(repo.folder)}: ${message(error)}`);
      }
    }
    this.lastPollAt = this.now();
    this.error = errors.join("\n") || null;
  }

  private async pollRepo(repo: AutopilotRepo): Promise<void> {
    const info = await this.repoInfo(repo);
    const listed = await this.gh(
      [
        "issue",
        "list",
        "--repo",
        info.name,
        "--label",
        LABELS.ready.name,
        "--state",
        "open",
        "--json",
        "number,title,body,url",
        "--limit",
        "50",
      ],
      repo.folder,
    );
    const issues = (JSON.parse(listed) as Issue[]).sort((a, b) => a.number - b.number);
    for (const issue of issues) {
      if (this.saved.paused || this.controller.signal.aborted) return;
      if (this.running.size >= this.config.maxRunning) return;
      if (this.startedToday() >= this.config.maxPerDay) return;
      const id = `${info.name}#${issue.number}`;
      if (this.running.has(id)) continue;
      const labeler = await this.labeler(info, issue.number, repo.folder);
      if (!(await this.mayLabel(labeler, repo.folder))) {
        await this.skip(info, repo, issue, labeler);
        continue;
      }
      this.launch(info, repo, issue);
    }
  }

  private async repoInfo(repo: AutopilotRepo): Promise<RepoInfo> {
    const known = this.repos.get(repo.folder);
    if (known) return known;
    const data = JSON.parse(
      await this.gh(["repo", "view", "--json", "nameWithOwner,defaultBranchRef"], repo.folder),
    ) as { nameWithOwner?: string; defaultBranchRef?: { name?: string } | null };
    const name = data.nameWithOwner;
    const base = data.defaultBranchRef?.name;
    if (!name || !base) throw new Error("gh could not tell which GitHub repo this folder is");
    const listed = JSON.parse(
      await this.gh(
        ["label", "list", "--repo", name, "--json", "name", "--limit", "500"],
        repo.folder,
      ),
    ) as { name: string }[];
    const have = new Set(listed.map((label) => label.name.toLowerCase()));
    for (const label of Object.values(LABELS)) {
      if (have.has(label.name.toLowerCase())) continue;
      await this.gh(
        [
          "label",
          "create",
          label.name,
          "--repo",
          name,
          "--color",
          label.color,
          "--description",
          label.description,
        ],
        repo.folder,
      );
    }
    const info = { name, base };
    this.repos.set(repo.folder, info);
    return info;
  }

  /** Who last added the ready label, from the issue's events. */
  private async labeler(info: RepoInfo, issue: number, folder: string): Promise<string | null> {
    const logins = await this.gh(
      [
        "api",
        `repos/${info.name}/issues/${issue}/events?per_page=100`,
        "--paginate",
        "--jq",
        `.[] | select(.event == "labeled" and .label.name == "${LABELS.ready.name}") | .actor.login`,
      ],
      folder,
    );
    return logins.split(/\r?\n/).filter(Boolean).at(-1) ?? null;
  }

  private async mayLabel(login: string | null, folder: string): Promise<boolean> {
    if (!login) return false;
    let allowed = this.config.labelers;
    if (!allowed.length) {
      this.viewer ??= (await this.gh(["api", "user", "--jq", ".login"], folder)).trim();
      allowed = [this.viewer];
    }
    return allowed.some((entry) => entry.toLowerCase() === login.toLowerCase());
  }

  /** Turns an issue down whose ready label came from someone not allowed to start builds. */
  private async skip(info: RepoInfo, repo: AutopilotRepo, issue: Issue, labeler: string | null) {
    const who = labeler ? `\`${labeler}\`` : "someone autopilot couldn't identify";
    const reason = `The \`${LABELS.ready.name}\` label was added by ${who}, who isn't allowed to start autopilot builds.`;
    await this.comment(
      info.name,
      repo.folder,
      issue.number,
      `Autopilot didn't start this issue. ${reason} Someone on the list in the autopilot config can add the label again.`,
    );
    await this.gh(
      [
        "issue",
        "edit",
        String(issue.number),
        "--repo",
        info.name,
        "--remove-label",
        LABELS.ready.name,
      ],
      repo.folder,
    );
    const now = this.now();
    const id = `${info.name}#${issue.number}`;
    this.saved.builds = [
      {
        ...this.blank(info, repo, issue, now),
        state: "skipped",
        note: reason,
      },
      ...this.saved.builds.filter((build) => build.id !== id),
    ];
    this.save();
  }

  private blank(info: RepoInfo, repo: AutopilotRepo, issue: Issue, now: number): Build {
    return {
      id: `${info.name}#${issue.number}`,
      repo: info.name,
      folder: repo.folder,
      issue: issue.number,
      title: issue.title,
      url: issue.url,
      state: "building",
      branch: "",
      worktree: "",
      sessionId: null,
      prUrl: null,
      note: "Starting",
      round: 0,
      models: [],
      startedAt: now,
      updatedAt: now,
    };
  }

  private launch(info: RepoInfo, repo: AutopilotRepo, issue: Issue): void {
    const now = this.now();
    const build = this.blank(info, repo, issue, now);
    this.saved.started.push(now);
    this.saved.builds = [build, ...this.saved.builds.filter((entry) => entry.id !== build.id)];
    this.save();
    const pipeline = this.build(build, info, repo, issue).finally(() => {
      this.running.delete(build.id);
    });
    this.running.set(build.id, pipeline);
  }

  private async build(build: Build, info: RepoInfo, repo: AutopilotRepo, issue: Issue) {
    const { folder } = repo;
    let worktree: string | null = null;
    try {
      await this.relabel(info.name, folder, issue.number, LABELS.building.name);
      await this.git(["fetch", "origin", "--prune"], folder);
      const branch = await this.freeBranch(
        folder,
        `switchboard/${issue.number}-${slugify(issue.title)}`,
      );
      worktree = this.freeWorktree(info, issue.number);
      mkdirSync(this.deps.worktrees, { recursive: true });
      // Forgets worktrees whose folders were deleted by hand, so their paths can be reused.
      await this.git(["worktree", "prune"], folder);
      await this.git(["worktree", "add", "-b", branch, worktree, `origin/${info.base}`], folder);
      const session = this.deps.sessions.create(worktree, {
        group: folder,
        title: `#${issue.number} ${issue.title}`,
      });
      this.update(build, { branch, worktree, sessionId: session.id });
      const outcome = await this.work(build, info, repo, issue, session.id, worktree);
      await this.finish(build, info, issue, worktree, outcome);
    } catch (error) {
      // Shutting down: the build stays in progress, and the next start hands it back.
      if (this.stopping) return;
      if (worktree && existsSync(worktree)) {
        await this.commitLeftovers(worktree, "Save the work in progress").catch(() => {});
      }
      await this.giveUp(build, `Autopilot hit an error: ${message(error)}`);
    } finally {
      if (worktree && !this.stopping) await this.removeWorktree(folder, worktree);
    }
  }

  private get stopping(): boolean {
    return this.controller.signal.aborted;
  }

  /** Ends a build partway when the dashboard shuts down, before it touches GitHub again. */
  private live(): void {
    if (this.stopping) throw new Error("The dashboard is shutting down");
  }

  /** The agent's rounds of work, each followed by the checks and, once they pass, a review. */
  private async work(
    build: Build,
    info: RepoInfo,
    repo: AutopilotRepo,
    issue: Issue,
    sessionId: string,
    worktree: string,
  ): Promise<Outcome> {
    const { fixRounds } = this.config;
    const makers = new Set<string>();
    let prompt = buildPrompt({
      repo: info.name,
      issue,
      branch: build.branch,
      base: info.base,
      checks: repo.checks,
    });
    let description = "";
    let checks: CheckResult[] = [];
    let review: Review | null = null;
    for (let round = 0; ; round += 1) {
      this.update(build, {
        state: round ? "fixing" : "building",
        round,
        note: round ? `Fix round ${round} of ${fixRounds}` : "The agent is working",
      });
      const run = await this.runAgent(sessionId, prompt);
      this.live();
      const models = this.models();
      for (const id of run.backends) {
        const backend = models.get(id);
        makers.add(modelMaker(backend?.model ?? id));
        const label = backend?.label ?? id;
        if (!build.models.includes(label)) build.models.push(label);
      }
      const done = (failure: string | null): Outcome => ({
        stopped: run.stopped,
        failure,
        description,
        checks,
        review,
        rounds: round,
      });
      if (run.stopped) return done("The build was stopped");
      if (run.error) return done(`The agent's run failed: ${run.error}`);
      description = run.reply.trim() || description;
      await this.commitLeftovers(worktree, "Commit changes the agent left uncommitted");

      this.update(build, { state: "checking", note: "Running the checks" });
      checks = await this.runChecks(repo.checks, worktree);
      this.live();
      const failed = checks.find((check) => check.status === "failed");
      if (failed) {
        if (round < fixRounds) {
          prompt = fixChecksPrompt(failed);
          continue;
        }
        return done(`\`${failed.command}\` still fails after ${round} of ${fixRounds} fix rounds`);
      }

      this.update(build, { state: "reviewing", note: "A model from another maker is reviewing" });
      review = await this.review(info, issue, repo.checks, worktree, makers);
      this.live();
      if (review.verdict === "changes" && round < fixRounds) {
        prompt = fixReviewPrompt(review);
        continue;
      }
      if (review.verdict === "approve") return done(null);
      if (review.verdict === "changes") {
        return done(
          `${review.reviewer} still asks for changes after ${round} of ${fixRounds} fix rounds`,
        );
      }
      return done(`It wasn't reviewed: ${review.findings}`);
    }
  }

  /** Opens the pull request, or hands the issue back when there is nothing to open. */
  private async finish(
    build: Build,
    info: RepoInfo,
    issue: Issue,
    worktree: string,
    outcome: Outcome,
  ) {
    if (outcome.stopped) {
      await this.commitLeftovers(worktree, "Save the work in progress when the build stopped");
      return this.giveUp(
        build,
        `The build was stopped. Its work so far is on the local branch \`${build.branch}\`.`,
      );
    }
    await this.commitLeftovers(worktree, "Commit changes the agent left uncommitted");
    const commits = Number(
      (await this.git(["rev-list", "--count", `origin/${info.base}..HEAD`], worktree)).trim(),
    );
    if (!commits) {
      const why = outcome.failure ? `${outcome.failure}, and the` : "The";
      return this.giveUp(build, `${why} agent made no commits, so there is no pull request.`);
    }
    const testChanges = testFileChanges(
      await this.git(["diff", "--name-status", `origin/${info.base}...HEAD`], worktree),
    );
    this.update(build, { state: "opening", note: "Opening the pull request" });
    await this.git(["push", "-u", "origin", build.branch], worktree);
    const draft = outcome.failure !== null;
    const body = prBody({
      issue: issue.number,
      description: outcome.description,
      checks: outcome.checks,
      review: outcome.review,
      testChanges,
      models: build.models,
      rounds: outcome.rounds,
      fixRounds: this.config.fixRounds,
      failure: outcome.failure,
    });
    const created = await this.gh(
      [
        "pr",
        "create",
        "--repo",
        info.name,
        "--base",
        info.base,
        "--head",
        build.branch,
        "--title",
        issue.title,
        "--body-file",
        "-",
        ...(draft ? ["--draft"] : []),
      ],
      worktree,
      body,
    );
    const prUrl = created.match(/https:\/\/\S+/)?.[0] ?? created.trim();
    if (!draft) {
      await this.relabel(info.name, build.folder, issue.number, LABELS.prOpen.name);
      this.update(build, { state: "pr-open", prUrl, note: "Checks pass and the review approved" });
      return;
    }
    this.update(build, { prUrl });
    await this.giveUp(
      build,
      `${outcome.failure}. The draft pull request ${prUrl} has the details.`,
    );
  }

  /** Moves the issue to needs-you and says why on it. */
  private async giveUp(build: Build, reason: string): Promise<void> {
    this.update(build, { state: "needs-you", note: reason });
    try {
      await this.relabel(build.repo, build.folder, build.issue, LABELS.needsYou.name);
      await this.comment(
        build.repo,
        build.folder,
        build.issue,
        `Autopilot needs you: ${reason}\n\nAdd the \`${LABELS.ready.name}\` label again to start over.`,
      );
    } catch (error) {
      this.update(build, { note: `${reason} Couldn't update the issue: ${message(error)}` });
    }
  }

  /** Builds a restart cut short go back to you, keeping their branches. */
  private async recover(): Promise<void> {
    for (const build of this.saved.builds.filter((entry) => ACTIVE.includes(entry.state))) {
      if (build.worktree && existsSync(build.worktree)) {
        await this.commitLeftovers(build.worktree, "Save the work in progress").catch(() => {});
        await this.removeWorktree(build.folder, build.worktree);
      }
      const kept = build.branch
        ? ` Its work so far is on the local branch \`${build.branch}\`.`
        : "";
      await this.giveUp(build, `The dashboard stopped while this build was running.${kept}`);
    }
  }

  private async runAgent(sessionId: string, text: string): Promise<AgentRun> {
    this.deps.sessions.send(sessionId, { text });
    const backends: string[] = [];
    for await (const event of this.deps.sessions.follow(sessionId, 0)) {
      if (event.type === "attempt" && !backends.includes(event.backend)) {
        backends.push(event.backend);
      }
    }
    const last = this.deps.sessions.get(sessionId).messages.at(-1);
    if (last?.role !== "assistant") {
      return { reply: "", error: "The run ended early", stopped: true, backends };
    }
    return {
      reply: last.content,
      error: last.error ?? null,
      stopped: last.stopped === true,
      backends,
    };
  }

  private models(): Map<string, { label: string; model: string }> {
    return new Map(
      this.deps.engine
        .status()
        .backends.map((backend) => [backend.id, { label: backend.label, model: backend.model }]),
    );
  }

  private async runChecks(commands: string[], worktree: string): Promise<CheckResult[]> {
    const results: CheckResult[] = [];
    let failed = false;
    for (const command of commands) {
      if (failed) {
        results.push({ command, status: "skipped", code: null, output: "" });
        continue;
      }
      const outcome = await this.deps.runCheck(command, worktree, this.controller.signal);
      results.push({
        command,
        status: outcome.ok ? "passed" : "failed",
        code: outcome.code,
        output: outcome.output,
      });
      failed = !outcome.ok;
    }
    return results;
  }

  /** A tool-free review by a model whose maker made none of the models that built it. */
  private async review(
    info: RepoInfo,
    issue: Issue,
    checks: string[],
    worktree: string,
    makers: Set<string>,
  ): Promise<Review> {
    const none = (findings: string): Review => ({ verdict: "none", reviewer: null, findings });
    const diff = await this.git(["diff", `origin/${info.base}...HEAD`], worktree);
    if (diff.length > MAX_REVIEW_DIFF) {
      return none(
        `the diff is ${diff.length.toLocaleString("en")} characters, too large to review`,
      );
    }
    const messages: ChatMessage[] = [
      { role: "user", content: reviewPrompt({ repo: info.name, issue, checks, diff }) },
    ];
    const hints = { task: "code" as const, priority: "quality" as const };
    let candidates;
    try {
      const decision = await this.deps.engine.route(
        { messages, hints: { ...hints, useDecisionModel: false } },
        this.controller.signal,
      );
      candidates = decision.candidates;
    } catch (error) {
      return none(`no model could take the review (${message(error)})`);
    }
    const models = this.models();
    const others = candidates.filter(
      (candidate) => !makers.has(modelMaker(models.get(candidate.id)?.model ?? candidate.id)),
    );
    if (!others.length) {
      return none(`no model from a maker other than ${[...makers].join(", ")} is available`);
    }
    for (const candidate of others.slice(0, MAX_REVIEWERS)) {
      let text = "";
      let finished = false;
      for await (const event of this.deps.engine.run(
        { messages, hints: { ...hints, backend: candidate.id }, alone: true },
        this.controller.signal,
      )) {
        if (event.type === "text") text += event.text;
        if (event.type === "done") finished = true;
      }
      const parsed = finished ? parseReview(text) : null;
      if (parsed) return { ...parsed, reviewer: candidate.label };
    }
    return none("no reviewer from another maker gave a verdict");
  }

  private async commitLeftovers(worktree: string, text: string): Promise<void> {
    if (!(await this.git(["status", "--porcelain"], worktree)).trim()) return;
    await this.git(["add", "--all"], worktree);
    await this.git(["commit", "-m", text], worktree);
  }

  private async refExists(folder: string, ref: string): Promise<boolean> {
    try {
      await this.git(["show-ref", "--verify", "--quiet", ref], folder);
      return true;
    } catch {
      return false;
    }
  }

  /** The branch name, or the first free one with a number on the end, so a retry keeps old work. */
  private async freeBranch(folder: string, base: string): Promise<string> {
    for (let attempt = 1; attempt < 100; attempt += 1) {
      const name = attempt === 1 ? base : `${base}-${attempt}`;
      if (await this.refExists(folder, `refs/heads/${name}`)) continue;
      if (await this.refExists(folder, `refs/remotes/origin/${name}`)) continue;
      return name;
    }
    throw new Error(`no free branch name like ${base}`);
  }

  private freeWorktree(info: RepoInfo, issue: number): string {
    const stem = path.join(this.deps.worktrees, `${info.name.replace("/", "-")}-${issue}`);
    let candidate = stem;
    for (let attempt = 2; existsSync(candidate); attempt += 1) candidate = `${stem}-${attempt}`;
    return candidate;
  }

  private async removeWorktree(folder: string, worktree: string): Promise<void> {
    try {
      await this.git(["worktree", "remove", "--force", worktree], folder);
    } catch (error) {
      console.error(`Could not remove the worktree ${worktree}:`, message(error));
    }
  }

  private relabel(repo: string, folder: string, issue: number, label: string) {
    const others = Object.values(LABELS)
      .map((entry) => entry.name)
      .filter((name) => name !== label)
      .flatMap((name) => ["--remove-label", name]);
    return this.gh(
      ["issue", "edit", String(issue), "--repo", repo, "--add-label", label, ...others],
      folder,
    );
  }

  private comment(repo: string, folder: string, issue: number, body: string) {
    return this.gh(
      ["issue", "comment", String(issue), "--repo", repo, "--body-file", "-"],
      folder,
      body,
    );
  }

  /** git keeps GitHub tokens, which a credential helper such as gh's may push with. */
  private git(args: string[], cwd: string): Promise<string> {
    const env = {
      ...withoutSecrets(this.deps.env ?? process.env, { keepGithubTokens: true }),
      GIT_TERMINAL_PROMPT: "0",
    };
    return this.deps.exec("git", args, { cwd, env });
  }

  private gh(args: string[], cwd: string, input?: string): Promise<string> {
    const env = {
      ...withoutSecrets(this.deps.env ?? process.env, { keepGithubTokens: true }),
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
    };
    return this.deps.exec("gh", args, { cwd, env, input });
  }
}
