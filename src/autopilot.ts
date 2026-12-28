import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withoutSecrets } from "model-backends";
import type { UsageLedger } from "model-backends";
import { advicePrompt, HANDBACK_ADVICE_SCHEMA, parseAdvice } from "./advice.ts";
import type { QuestionAdvice } from "./advice.ts";
import {
  ASK_EFFORT,
  askable,
  askModels,
  backendModels,
  message,
  modelMaker,
  runAgentTurn,
} from "./agents.ts";
import type { AgentRun, Schema } from "./agents.ts";
import type { Alert, Alerts } from "./alerts.ts";
import { EXEC_TIMEOUT_MS } from "./commands.ts";
import type { Exec, RunCheck } from "./commands.ts";
import { raiseEffort, sizeEffort } from "./effort.ts";
import type { Engine } from "./engine.ts";
import { folderName } from "./folders.ts";
import type { SessionStore } from "./sessions.ts";
import { hasAll, isListOf, isRecord, type StateDamage, StateFile } from "./state-file.ts";
import { buildJob, summarize } from "./token-usage.ts";
import type { TokenSummary } from "./token-usage.ts";
import type {
  AutopilotConfig,
  AutopilotRepo,
  CallTag,
  Effort,
  GoalSize,
  RunHints,
} from "./types.ts";

export { buildJob, modelMaker };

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
  refineGoal: {
    name: "autopilot: refine-goal",
    color: "5319e7",
    description: "Refine the goal in the issue, then label it ready",
  },
} as const;

export type BuildState =
  | "drafting"
  | "building"
  | "checking"
  | "reviewing"
  | "fixing"
  | "opening"
  | "pr-open"
  | "merged"
  | "refine-goal"
  | "needs-you"
  | "skipped";

const ACTIVE: BuildState[] = ["drafting", "building", "checking", "reviewing", "fixing", "opening"];

/** States in which a build has handed its issue back to you, for you to decide what's next. */
const HANDED_BACK = ["refine-goal", "needs-you"] as const;

/** States a build can end in with work on its branch for the next build to carry on from. */
const RESUMABLE: BuildState[] = ["refine-goal", "needs-you", "skipped"];

/**
 * Whether the next build of the issue carries on from this one's branch: it has one, and no PR
 * unless the next build goes on with that too.
 */
function resumable(build: Build): boolean {
  return RESUMABLE.includes(build.state) && carriesOn(build);
}

function carriesOn(build: Pick<Build, "branch" | "prUrl" | "reuse">): boolean {
  return build.branch !== "" && (!build.prUrl || build.reuse !== null);
}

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
  /**
   * How the next build of the issue goes on with this one's branch and pull request: "judge" when
   * the checks passed but no model gave a verdict, so only that is done again, or "build" when the
   * agent has more to do. Null when there is no pull request, or the next build starts over.
   */
  reuse: "judge" | "build" | null;
  /** What is happening now, or why the build stopped. */
  note: string;
  /** Fix rounds used so far. */
  round: number;
  /** The models that worked on it, by label, including on earlier builds of its branch. */
  models: string[];
  /**
   * The backends that worked on its branch, earlier builds included, by id. None of them may judge
   * it, nor another backend running the same model on the same account. Null when they can't all
   * be known, since an earlier build was saved without them: then no model may.
   */
  builders: string[] | null;
  /**
   * Why no model could judge the branch's work, when that's why the build stopped. A build of the
   * issue waits to start until one can, rather than judging again only to stop the same way.
   */
  noJudge?: string | null;
  /**
   * The last verdict a model gave on its branch's work, earlier builds included, with the start of
   * its findings: the next goal check is told it. Kept only while a build may still carry on from
   * it, and never sent to the panel. `goalHash` says which goal it judged without keeping its text.
   */
  lastVerdict?: (Review & { goalHash: string }) | null;
  /**
   * An issue update still to make, kept until GitHub takes it: the label to set ("" clears every
   * autopilot label), then the comment. Each is null once done.
   */
  pending: { label: string | null; comment: string | null } | null;
  /** Why the last try at that update failed, or why the issue wasn't labelled ready again. */
  handoffError: string | null;
  /**
   * How labelling this hand-back ready from the panel stands: "asked" until GitHub takes it,
   * "done" once it has, or "refused" when the issue had moved on. The next build has a new record.
   */
  relabel?: "asked" | "done" | "refused";
  /**
   * Its worktree and session are still to be closed: set before the worktree is made, cleared
   * once it is removed or kept and the session sealed. A shutdown in between leaves it set, and
   * the next start closes them, whatever state the build ended in.
   */
  cleanup: boolean;
  /**
   * Why the build handed the goal back to you, which the next build on its branch is told. Model
   * output and check results only, never issue text.
   */
  handback: string | null;
  /**
   * What the agent said is wrong with a locked path, such as an acceptance test with a bug, when
   * that's why it handed the goal back. Model output only.
   */
  lockedTest?: string | null;
  /**
   * What you're deciding about an issue handed back to you, laid out as options with one
   * recommended, from its goal and why it came back: undefined until a model has been asked, null
   * when none could. Model output only.
   */
  advice?: QuestionAdvice | null;
  /**
   * Stopped by hand from its session, rather than failing or the dashboard stopping: the app
   * orchestrator waits for you rather than building the goal again by itself.
   */
  stopped?: boolean;
  /** Started by the app orchestrator, which asks you about the goal itself when it comes back. */
  forApp?: boolean;
  /** How big the app orchestrator's planner said the goal is, which sets the first turn's effort. */
  size?: GoalSize;
  startedAt: number;
  updatedAt: number;
}

export interface CheckResult {
  command: string;
  status: "passed" | "failed" | "skipped";
  code: number | null;
  output: string;
}

/** A judgement of the diff against the goal, by a model that didn't build it. */
export interface Review {
  /**
   * "impossible" when the goal can't be met as written, and "none" when no model that didn't
   * build it could judge it.
   */
  verdict: "met" | "unmet" | "impossible" | "none";
  reviewer: string | null;
  /** The backend id of the model that gave the verdict, so it can be asked first next time. */
  backend?: string;
  /** The reviewer's findings, or why there was no review. */
  findings: string;
  /** Whether there was no verdict only because no model gave one in time, so asking again may. */
  askAgain?: boolean;
  /** Whether no model could even be asked, so asking again waits until one can be. */
  blocked?: boolean;
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
}

/** Who did something to an issue, and when. A null login is an account GitHub no longer has. */
interface IssueAct {
  login: string | null;
  at: number;
}

/** A labelled issue's text with who labelled and changed it, all from one answer by GitHub. */
interface LabelledIssue {
  issue: Issue;
  /** Whether it is open and labelled ready. */
  ready: boolean;
  /** Who last added the ready label, or null when GitHub shows nobody adding it. */
  labelled: IssueAct | null;
  /** The body edits and title changes made since then. */
  changes: (IssueAct & { what: "description" | "title" })[];
  /** Whether there were more changes since then than GitHub sent. */
  more: boolean;
}

interface RepoInfo {
  /** `owner/name`. */
  name: string;
  /** The branch builds start from and PRs target: the default one, unless the repo names another. */
  base: string;
}

/** A build's call in the ledger, at one stage of the build. */
function buildTag(build: Build, stage: string): CallTag {
  return { job: buildJob(build), stage };
}

/** The most builds a day the config or the dashboard takes. */
export const MAX_PER_DAY = 100;

/**
 * Labels the shipped config gave its Claude backends while they named a plan, and what each starts
 * with now. Builds saved before builders were recorded know their models only by these.
 */
const RENAMED_LABELS = [
  ["Claude Max · ", "Claude · "],
  ["Claude Pro · ", "Claude (second sign-in) · "],
] as const;

/** A saved label as the shipped config has it now. */
function currentLabel(label: string): string {
  const renamed = RENAMED_LABELS.find(([old]) => label.startsWith(old));
  return renamed ? renamed[1] + label.slice(renamed[0].length) : label;
}

function validCap(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_PER_DAY;
}

/** A build as saved by this version or an older one. */
type SavedBuild = Build & { makers?: string[] | null };

/** Whether a saved entry has what every version kept of a build, so nothing fails on it later. */
function isBuild(value: unknown): value is SavedBuild {
  const isText = (entry: unknown) => typeof entry === "string";
  return (
    isRecord(value) &&
    hasAll(value, "string", ["id", "repo", "folder", "title", "url"]) &&
    hasAll(value, "string", ["state", "branch", "worktree", "note"]) &&
    hasAll(value, "number", ["issue", "round", "startedAt", "updatedAt"]) &&
    isListOf(value.models, isText) &&
    isListOf(value.builders ?? [], isText) &&
    (value.pending == null || isRecord(value.pending)) &&
    (value.advice == null || (isRecord(value.advice) && Array.isArray(value.advice.options)))
  );
}

interface Saved {
  paused: boolean;
  /** Whether it's paused only because its saved state was damaged. Older files lack this. */
  pausedByDamage?: boolean;
  /** Your cap on builds a day as set in the dashboard, or null for the config's. */
  maxPerDay: number | null;
  /** When each build started, for the daily cap. */
  started: number[];
  builds: Build[];
  /** Whether builders were recorded as each model started. Files from before that lack this. */
  tracksBuilders: true;
  /** Whether hand-backs are laid out as options. Files from before that lack this. */
  advises: true;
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
  /** Whether it's paused only because its saved state was damaged. */
  pausedByDamage: boolean;
  /** What was wrong with its saved state when the dashboard started, or null. */
  damage: StateDamage | null;
  builds: BuildEntry[];
}

/** A build as the panel shows it, with the tokens the ledger has for it. */
export interface BuildEntry extends Omit<Build, "lastVerdict"> {
  /** Reported numbers only; null until a call of the build has been recorded. */
  tokens: TokenSummary | null;
}

interface Outcome {
  stopped: boolean;
  /** Why the build isn't ready to merge, or null when checks pass and the goal is met. */
  failure: string | null;
  /**
   * Why the goal goes back to you rather than to a pull request: it can't be met as written, or
   * the rounds ran out before it was.
   */
  refine: string | null;
  /** What the agent says is wrong with a locked path, when that's why the goal went back. */
  lockedTest: string | null;
  description: string;
  checks: CheckResult[];
  review: Review | null;
  rounds: number;
  /** The commit the last checks and review ran on, which is what gets pushed. */
  sha: string | null;
}

/**
 * What an agent's turn is, which sets its effort: the first of the build, one that keeps the
 * level the turn before ran at, or a fix round that raises it after a failure.
 */
type Turn = { kind: "first" } | { kind: "keep" } | { kind: "raise"; after: string };

/** Where a build's work is at, kept from one stretch of it to the next. */
interface Run {
  worktree: string;
  /** Branches on GitHub with work that merging in conflicts with: the base, or the build's own. */
  conflicts: string[];
  /** Whether the branch's work only needs checking and judging, with no agent first. */
  judgeFirst: boolean;
  /** The pull request description so far. */
  description: string;
  /** The agent's session, once one has been needed. */
  session: { sessionId: string; key: string } | null;
  /** The backend the agent's last turn ran on and the effort it ran at, when it had one. */
  effort: { backend: string; effort: Effort } | null;
  /** Fix rounds used so far. */
  round: number;
  /**
   * The diff last found to meet the goal and the commit it was judged at, so the same diff isn't
   * judged twice and a later check is told what changed since.
   */
  met: { diff: string; review: Review; sha: string } | null;
  /**
   * What came of asking Copilot to review the pull request before it merges, for the build's
   * note; null until it has been asked, or found not to be worth asking. It's asked once a build.
   */
  copilot: string | null;
  /** What the agent is asked first in the next stretch of work, such as Copilot's comments. */
  ask: string | null;
  /**
   * The commit last pushed to the pull request with its description, so one that waited for
   * Copilot unchanged isn't published again over edits made meanwhile.
   */
  published: string | null;
}

/** A comment Copilot left on the code in its review of a pull request. */
export interface CopilotComment {
  path: string;
  /** The line it's on, or null when GitHub gives none, such as on a whole file. */
  line: number | null;
  body: string;
}

export interface AutopilotDeps {
  config: AutopilotConfig;
  sessions: Pick<SessionStore, "create" | "send" | "follow" | "get" | "hold" | "seal">;
  engine: Pick<Engine, "route" | "run" | "status">;
  /** Runs git and gh. */
  exec: Exec;
  /** Takes out the secrets a model may quote, before its reply is shortened, kept or posted. */
  clean?: (text: string) => string;
  runCheck: RunCheck;
  /** Where builds, the pause switch and start times are kept; null keeps them in memory. */
  file: string | null;
  /** Where build worktrees go, outside every repo's own folder. */
  worktrees: string;
  env?: Env;
  now?: () => number;
  /**
   * Model Switchboard's own main checkout, where autopilot never merges, whatever a repo's
   * `autoMerge` says: a merge there could change the rules autopilot runs by.
   */
  ownFolder?: string;
  /** Where an issue handed back to you is announced. */
  alerts?: Pick<Alerts, "raise">;
  /** Where each build's tokens are read from, for the panel. Without it, none are shown. */
  ledger?: Pick<UsageLedger, "jobUsage">;
  /** Waits, such as between looks for Copilot's review, ending early with an error on shutdown. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const DAY_MS = 24 * 60 * 60_000;
/** Times a met goal takes in what merged to the base while it built, before it comes to you. */
const MAX_CATCH_UPS = 5;
/** Finished builds the panel keeps listing. */
const MAX_KEPT = 30;
/** Bigger diffs are left unreviewed rather than cut, since a partial review could approve. */
const MAX_REVIEW_DIFF = 200_000;
/** The most of an earlier verdict's findings the next goal check is given. */
const MAX_EARLIER_FINDINGS = 10_000;
/** How long a pull request waits for Copilot's review before it merges without one. */
const COPILOT_WAIT_MS = 15 * 60_000;
/** How often GitHub is asked whether Copilot's review is in. */
const COPILOT_POLL_MS = 30_000;
/** How far past that wait its last look may run, so that a look made as it ends can finish. */
const COPILOT_OVERRUN_MS = 5_000;
/** How long a repo whose last pull request got no Copilot review in time isn't asked again. */
const COPILOT_QUIET_MS = 6 * 60 * 60_000;
/** The waits between looks at whether a pull request autopilot asked GitHub to merge has. */
const MERGE_LOOK_WAITS_MS = [2_000, 5_000, 10_000];
/** The GitHub App account Copilot's pull request reviews come from, as the REST API names it. */
const COPILOT_REVIEWER = "copilot-pull-request-reviewer[bot]";
/** Copilot as the REST API lists it among a pull request's requested reviewers. */
const COPILOT_REQUESTED = "Copilot";
const MAX_COPILOT_COMMENT = 4_000;
const MAX_OUTPUT_IN_PR = 3_000;
const MAX_OUTPUT_IN_PROMPT = 8_000;
const MAX_BODY = 60_000;
const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$/i;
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

/** Whether two folders are the same one, through links and the case the disk ignores. */
export function sameFolder(a: string, b: string): boolean {
  const real = (folder: string) => {
    try {
      return realpathSync.native(folder);
    } catch {
      return path.resolve(folder);
    }
  };
  const [first, second] = [real(a), real(b)];
  if (process.platform === "win32" || process.platform === "darwin") {
    return first.toLowerCase() === second.toLowerCase();
  }
  return first === second;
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

/** The start of a text, such as findings listed most important first, cut to `max` characters. */
export function head(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** A pull request's number, from its URL. */
function prNumber(prUrl: string): string {
  return prUrl.match(/\/pull\/(\d+)/)?.[1] ?? prUrl;
}

/** The start of a model's text on one line, for a note. */
function brief(text: string, max = 300): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function quoted(commands: string[]): string {
  return commands.map((command) => `\`${command}\``).join(", ");
}

const HEADING_START = /^ {0,3}(#{1,6})\s+/;
/** Starts a code fence. With a backtick later on its line, backticks are inline code instead. */
const FENCE_START = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_END = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** Where the inline code opened by `length` backticks before `from` ends, or -1 if it doesn't. */
function codeEnd(line: string, from: number, length: number): number {
  const runs = /`+/g;
  runs.lastIndex = from;
  for (let run = runs.exec(line); run; run = runs.exec(line)) {
    if (run[0].length === length) return runs.lastIndex;
  }
  return -1;
}

/**
 * A line outside code fences without its HTML comments, and whether one is still open at its end.
 * `comment` says whether one was open at its start. Comment marks in inline code are text.
 */
function withoutComments(line: string, comment: boolean): { text: string; comment: boolean } {
  const marks = /\\.|`+|<!--/g;
  // Lengths of backtick runs with no match in the rest of the line, so each is looked for once.
  const unmatched = new Set<number>();
  let text = "";
  let kept = 0;
  if (comment) {
    const end = line.indexOf("-->");
    if (end === -1) return { text, comment };
    kept = marks.lastIndex = end + 3;
  }
  for (let mark = marks.exec(line); mark; mark = marks.exec(line)) {
    const found = mark[0];
    if (found === "<!--") {
      text += line.slice(kept, mark.index);
      const end = line.indexOf("-->", marks.lastIndex);
      if (end === -1) return { text, comment: true };
      kept = marks.lastIndex = end + 3;
    } else if (found.startsWith("`") && !unmatched.has(found.length)) {
      const end = codeEnd(line, marks.lastIndex, found.length);
      if (end === -1) unmatched.add(found.length);
      else marks.lastIndex = end;
    }
  }
  return { text: text + line.slice(kept), comment: false };
}

/** A line of Markdown as it shows. */
interface ShownLine {
  /** What it says, without HTML comments. */
  text: string;
  /** Whether it belongs to a code fence. */
  code: boolean;
  /** Whether it starts inside an HTML comment. */
  comment: boolean;
}

/** Each line as it shows, with code fences kept whole and HTML comments left out. */
function shownLines(lines: string[]): ShownLine[] {
  let fence: string | null = null;
  let comment = false;
  return lines.map((line) => {
    if (fence !== null) {
      if (FENCE_END.exec(line)?.[1]?.startsWith(fence)) fence = null;
      return { text: line, code: true, comment: false };
    }
    if (!comment) {
      fence = FENCE_START.exec(line)?.[1] ?? null;
      if (fence !== null) return { text: line, code: true, comment: false };
    }
    const shown = withoutComments(line, comment);
    const before = comment;
    comment = shown.comment;
    return { text: shown.text, code: false, comment: before };
  });
}

/** A line's heading level and title, or null, in time that grows only with the line's length. */
function headingOf(line: string): { level: number; title: string } | null {
  const start = HEADING_START.exec(line);
  if (!start) return null;
  // The lookbehind tries each run of # marks once, not again from each mark in it.
  const title = line
    .slice(start[0].length)
    .trimEnd()
    .replace(/(?<!#)#+$/, "")
    .trimEnd();
  // A line break JavaScript knows but the lines weren't split at, such as a lone \r.
  if (/[\n\r\u2028\u2029]/.test(title)) return null;
  return { level: (start[1] as string).length, title };
}

/**
 * Each line's heading level and title, or level 0 for a line that isn't a heading. Lines inside
 * code fences or HTML comments don't count, since they show as code or not at all.
 */
export function headingLevels(lines: string[]): { level: number; title: string }[] {
  return shownLines(lines).map(({ text, code, comment }) => {
    const heading = code || comment ? null : headingOf(text);
    return heading ?? { level: 0, title: "" };
  });
}

/** A section of the issue under a heading named Goal: from its heading to the next as big. */
interface GoalSection {
  start: number;
  end: number;
  level: number;
  /** What it says, without HTML comments such as a template's placeholder. */
  text: string;
}

/** Every Goal section in the issue's lines. */
function goalSections(lines: string[]): GoalSection[] {
  const sections: GoalSection[] = [];
  const shown = shownLines(lines);
  const close = (start: number, level: number, end: number) =>
    sections.push({
      start,
      end,
      level,
      // A comment's line breaks go with it.
      text: shown
        .slice(start + 1, end)
        .map(({ text, comment }) => (comment ? text : `\n${text}`))
        .join("")
        .trim(),
    });
  let open: { start: number; level: number } | null = null;
  for (const [index, { level, title }] of headingLevels(lines).entries()) {
    if (!level) continue;
    if (open && level <= open.level) {
      close(open.start, open.level, index);
      open = null;
    }
    if (!open && /^goal:?$/i.test(title)) open = { start: index, level };
  }
  if (open) close(open.start, open.level, lines.length);
  return sections;
}

/**
 * `text` with its headings moved below `level`, so none ends a section at that level. Past the
 * smallest heading there is, a heading becomes a bold line.
 */
export function nestHeadings(text: string, level: number): string {
  const lines = text.split(/\r?\n/);
  const levels = headingLevels(lines);
  return lines
    .map((line, index) => {
      const own = levels[index] as { level: number; title: string };
      if (!own.level || own.level > level) return line;
      return level >= 6 ? `**${own.title}**` : `${"#".repeat(level + 1)} ${own.title}`;
    })
    .join("\n");
}

/** The issue's goal: what its first Goal section with anything in it says, or null. */
export function goalOf(body: string): string | null {
  return goalSections(body.split(/\r?\n/)).find((section) => section.text)?.text ?? null;
}

/** Stands for a goal's text, so a saved verdict can tell whether the goal was edited since. */
export function goalHash(goal: string): string {
  return createHash("sha256").update(goal).digest("hex");
}

/** The issue's text without its Goal sections, which prompts give on their own. */
export function withoutGoal(body: string): string {
  const lines = body.split(/\r?\n/);
  const sections = goalSections(lines);
  return lines
    .filter(
      (_, index) => !sections.some((section) => index >= section.start && index < section.end),
    )
    .join("\n")
    .trim();
}

/**
 * The issue's body with `goal` as its goal: in place of what its goal says now, in an empty Goal
 * section if that is all it has, or under a new Goal heading at the end.
 */
export function replaceGoal(body: string, goal: string): string {
  const lines = body.split(/\r?\n/);
  const sections = goalSections(lines);
  const target = sections.find((section) => section.text) ?? sections[0];
  if (!target) {
    const before = body.trimEnd();
    return `${before ? `${before}\n\n` : ""}## Goal\n\n${nestHeadings(goal.trim(), 2)}\n`;
  }
  // Its headings go below the Goal heading's level, so the whole goal stays in its section.
  const nested = nestHeadings(goal.trim(), target.level);
  const after = lines.slice(target.end);
  return [...lines.slice(0, target.start + 1), "", nested, "", ...after].join("\n");
}

/** What a model is asked so you have a goal to refine instead of a blank page. */
export function draftGoalPrompt(input: { repo: string; issue: Issue; checks: string[] }): string {
  const { repo, issue, checks } = input;
  return [
    `Draft the goal for GitHub issue #${issue.number} in ${repo}. An AI agent will build the issue on its own, and after each of its rounds a model from another company will check the diff against this goal, so the goal is the definition of done. The issue's author refines your draft before any build starts.`,
    "",
    "Write it in Markdown, with no heading:",
    "- One sentence on the end state once the issue is done.",
    '- "Done when:", then 2 to 7 points, one line each. Make each one something a reviewer can confirm from the diff and the check results alone, such as a behavior and the test that shows it.',
    '- "Out of scope:", then what the build must leave alone, if the issue suggests anything.',
    '- "Open questions:", then only the decisions the issue leaves open that change what done means, for the author to settle. Leave it out when there are none.',
    "",
    `Don't invent requirements the issue doesn't ask for${checks.length ? `, and don't list the repo's checks (${quoted(checks)}), which must pass anyway` : ""}. Keep it under 1,500 characters. Reply with only the goal.`,
    "",
    `Issue #${issue.number}: ${issue.title}`,
    "",
    issue.body.trim() || "(The issue has no description.)",
  ].join("\n");
}

/**
 * A drafted goal, ready to go under the issue's Goal heading: without a Goal heading of its own,
 * and with its headings made smaller, so none of them ends the section.
 */
export function cleanDraft(text: string): string {
  return text
    .trim()
    .replace(/^ {0,3}#{1,6}\s+goal:?\s*#*\s*\n+/i, "")
    .replace(/^ {0,3}#{1,2}(?=\s)/gm, "###")
    .trim();
}

/**
 * What follows `tag` when a reply starts with it, on its first line, as the prompt asks; null
 * otherwise. Markdown emphasis around the tag is allowed, and the tag's case must match, so a
 * finished description that mentions such a phrase isn't read as one.
 */
export function taggedReply(reply: string, tag: string): string | null {
  const first = reply.trimStart().replace(/^[>*_#-]*\s*/, "");
  if (!first.startsWith(tag)) return null;
  return (
    first
      .slice(tag.length)
      .replace(/^[*_]*/, "")
      .trim() || "(The agent didn't say what.)"
  );
}

/** What the agent says the goal needs, when it stopped because the goal can't be met as written. */
export function goalQuestion(reply: string): string | null {
  return taggedReply(reply, "GOAL QUESTION:");
}

/**
 * What the agent says is wrong with a locked path, when it stopped because of that: a LOCKED TEST:
 * line, or a goal question that names a locked path, as agents told only of goal questions do.
 */
export function lockedTestReport(reply: string, locked: string[]): string | null {
  const report = taggedReply(reply, "LOCKED TEST:");
  if (report) return report;
  const question = goalQuestion(reply);
  if (!question) return null;
  const text = question.replaceAll("\\", "/");
  const named = locked.map(lockedEntry).some((entry) => entry !== null && text.includes(entry));
  return named ? question : null;
}

/** What labelling a handed-back issue ready again does: carry on from its branch, or start over. */
function readyAgain(build: Pick<Build, "prUrl" | "branch" | "reuse" | "noJudge">): string {
  if (!carriesOn(build)) return "to start over";
  if (build.reuse !== "judge") return "to carry on from its branch";
  return build.noJudge
    ? "to have its work judged, without building it again, once a model that didn't build it is free: until then it waits"
    : "to have its work judged again, without building it again";
}

/**
 * What a build handed back to you sends: a short fixed summary and a link. The issue's comment
 * has the full reason, which can quote agent or tool output, so the alert never does.
 */
export function needsYouAlert(
  build: Pick<
    Build,
    "id" | "repo" | "issue" | "url" | "prUrl" | "branch" | "reuse" | "noJudge" | "startedAt"
  >,
  summary: string,
): { key: string; alert: Alert } {
  const pr = build.prUrl ? ` Its pull request is ${build.prUrl}.` : "";
  return {
    key: `autopilot:${build.id}:${build.startedAt}`,
    alert: {
      title: `Autopilot needs you on ${build.repo}#${build.issue}`,
      message: `${summary}. The issue says why.${pr} Add the \`${LABELS.ready.name}\` label again ${readyAgain(build)}.`,
      link: build.url,
    },
  };
}

/** What a build prompt is made from. */
export interface BuildPromptInput {
  repo: string;
  issue: Issue;
  goal: string;
  branch: string;
  base: string;
  checks: string[];
  /** Paths the build may not change, such as acceptance tests. */
  locked?: string[];
  /**
   * Set when this build carries on from an earlier one's branch: why that build handed the goal
   * back, or "" when that isn't known.
   */
  resumed?: string | null;
  /** Branches on GitHub it lacks work from, which merging in conflicts with. */
  conflicts?: string[];
}

/** The name the router is given for autopilot's build instructions. */
export const BUILD_FRAME = "Autopilot's build instructions";

/**
 * What the building agent is asked to do, in two parts: the fixed instructions that frame every
 * build, then the goal and the issue. The router sizes the build by the second part alone, so the
 * instructions don't make every goal look long and hard.
 */
export function buildParts(input: BuildPromptInput): { frame: string; request: string } {
  const { repo, issue, goal, branch, base, checks, locked = [], resumed, conflicts = [] } = input;
  const where =
    typeof resumed === "string"
      ? `You are in a git worktree on branch ${branch}, which already has the commits of an earlier build toward this goal: carry on from them. The goal may have been refined since.`
      : `You are in a git worktree on branch ${branch}, made from ${base}.`;
  const background = withoutGoal(issue.body);
  // The epic planner lists the files a goal starts from under this heading, outside the goal.
  const startHere = headingLevels(background.split(/\r?\n/)).some(
    ({ level, title }) => level && /^start here:?$/i.test(title),
  );
  const frame = [
    `Work on GitHub issue #${issue.number} in ${repo} until its goal is met. ${where} No one is watching, so make the decisions yourself instead of asking questions.`,
    "",
    ...(resumed ? ["Why the earlier build stopped:", "", resumed.trim(), ""] : []),
    ...conflicts.flatMap((name) => [
      name === base
        ? `This branch is behind ${base}, and merging it in conflicts. Start by merging origin/${base} and resolving the conflicts, then carry on.`
        : `Commits were added to ${name} on GitHub, and merging them in conflicts. Start by merging origin/${name} and resolving the conflicts, then carry on.`,
      "",
    ]),
    "The goal, which comes after these instructions, is the definition of done, and its author agreed it before this build started. When you finish, the repo's checks run and a model from another company checks your diff against every point of the goal. Anything it finds unmet comes back to you.",
    "",
    "How to work:",
    "- Work only in this folder, and follow the repo's AGENTS.md or CLAUDE.md if it has one.",
    ...(startHere
      ? [
          "- Start with the files under the issue's Start here heading: read them first, and add the ones marked new where they're named. They're a starting point, not a limit: other files may need changing too.",
        ]
      : []),
    "- Commit in small, logical steps with clear messages. Don't push and don't open a pull request: Model Switchboard does that once the checks pass and the goal is met.",
    checks.length
      ? `- The checks are ${quoted(checks)}. Run them yourself before you finish.`
      : "- The repo has no checks set up here, so test your change yourself.",
    "- Never weaken, skip or delete existing tests to get the checks to pass.",
    ...(locked.length
      ? [
          `- These paths are locked, and a build that changes them doesn't count: ${quoted(locked)}. They hold the acceptance tests that check your work from outside, so make them pass without touching them.`,
          "- If a locked test is itself wrong, so that it fails on what the goal asks for however the code is written (such as a bug in the test), commit what you have and reply with only a line that starts LOCKED TEST: and names the file, the test and what's wrong with it. Another agent checks it against the charter and fixes it if it's wrong. Never do that because a test is hard to pass.",
        ]
      : []),
    "- Do only what the goal asks. If it can't be met as written, because it contradicts itself or the code or needs a decision only its author can make, commit what you have and reply with only a line that starts GOAL QUESTION: and says what in the goal has to change. Never do that because the work is hard or slow.",
    `- When you are done, reply with only the pull request description. Follow the repo's pull request template if it has one (such as .github/pull_request_template.md), and include "Closes #${issue.number}". Refer to files by their path in the repo, such as src/app.ts, never by a path on this machine or a file:// link.`,
  ].join("\n");
  const request = [
    "Goal:",
    "",
    goal,
    "",
    `Issue #${issue.number}: ${issue.title}`,
    "",
    background || "(The issue says nothing beyond its goal.)",
  ].join("\n");
  return { frame, request };
}

/** What the building agent is asked to do: its instructions, then the goal and the issue. */
export function buildPrompt(input: BuildPromptInput): string {
  const { frame, request } = buildParts(input);
  return `${frame}\n\n${request}`;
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

/** The paths in `git status --porcelain` output. */
export function changedFiles(porcelain: string): string[] {
  return porcelain
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => line.slice(3));
}

/** Sends files the checks changed or added back to the agent to commit or prevent. */
export function fixChangedFilesPrompt(porcelain: string): string {
  return `Running the checks changed or added these files: ${changedFiles(porcelain).join(", ")}. Commit them if they belong in this change, such as code a formatter rewrote, or stop the checks from leaving them, such as by adding them to .gitignore. Then commit, and reply again with only the full pull request description.`;
}

/**
 * A locked entry as a repo-relative path with `/` between folders, or null when it can't name
 * anything in the repo: empty, absolute, outside it, or a pattern rather than a path.
 */
export function lockedEntry(entry: string): string | null {
  const slashed = entry.trim().replaceAll("\\", "/");
  if (!slashed || slashed.startsWith("/") || /^[a-z]:/i.test(slashed) || /[*?[\]]/.test(slashed)) {
    return null;
  }
  const bare = path.posix.normalize(slashed).replace(/\/+$/, "");
  if (!bare || bare === "." || bare === ".." || bare.startsWith("../")) return null;
  return slashed.endsWith("/") ? `${bare}/` : bare;
}

/** Whether a path, with `/` between folders, is under a locked entry: a file or a folder. */
function isLocked(file: string, entry: string): boolean {
  const locked = lockedEntry(entry);
  if (!locked) return false;
  if (locked.endsWith("/")) return file.startsWith(locked);
  return file === locked || file.startsWith(`${locked}/`);
}

/** One change in a diff: git's status, such as M or R087, and the path, or both for a rename. */
interface FileChange {
  status: string;
  from: string;
  /** The new path of a rename or copy. */
  to?: string;
}

/**
 * The changes in `git diff -z --name-status` output. Without `-z`, git quotes and escapes names
 * with non-ASCII characters, so they no longer match the files they name.
 */
function fileChanges(nameStatus: string): FileChange[] {
  const fields = nameStatus.split("\0");
  const changes: FileChange[] = [];
  // Each change is its status and path, then the new path for a rename or copy. A NUL ends each.
  for (let index = 0; index + 1 < fields.length;) {
    const [status, from, to] = fields.slice(index, index + 3) as [string, string, string?];
    const moved = /^[RC]/.test(status);
    changes.push(moved ? { status, from, to } : { status, from });
    index += moved ? 3 : 2;
  }
  return changes;
}

/** The locked paths a diff adds, changes, renames or deletes, from `git diff -z --name-status`. */
export function lockedChanges(nameStatus: string, locked: string[]): string[] {
  if (!locked.length) return [];
  const touched = new Set<string>();
  const paths = fileChanges(nameStatus).flatMap(({ from, to }) => (to ? [from, to] : [from]));
  for (const file of paths.map((entry) => entry.replaceAll("\\", "/"))) {
    if (locked.some((entry) => isLocked(file, entry))) touched.add(file);
  }
  return [...touched];
}

/** Sends locked paths the build changed back to the agent to restore. */
export function fixLockedPrompt(paths: string[], base: string): string {
  return `You changed paths that are locked: ${paths.join(", ")}. Builds may not change them, since they hold the acceptance tests that check the work from outside. Put each back as it is on ${base} (\`git checkout origin/${base} -- <path>\`, or delete a file you added), and meet the goal without changing them. Then commit, and reply again with only the full pull request description.`;
}

/**
 * Has the agent take in what was added on GitHub while it worked, when git can't: to the base, or
 * to the build's own branch.
 */
export function catchUpPrompt(base: string, conflicts: string[]): string {
  const merges = conflicts.map((name) => {
    const added =
      name === base
        ? `Other work merged into ${base} while you worked, and merging it`
        : `Commits were added to ${name} on GitHub while you worked, and merging them`;
    return `${added} into this branch conflicts. Merge origin/${name}, resolve the conflicts so that both that work and yours do what they're for, and commit.`;
  });
  return `${merges.join("\n\n")} Then reply again with only the full pull request description.`;
}

/** Sends the goal points a reviewer found unmet back to the agent. */
export function fixGoalPrompt(review: Review): string {
  return [
    `${review.reviewer ?? "A reviewer"} checked the diff against the goal and found it isn't met yet. Fix what's missing and commit, then reply again with only the full pull request description, saying which findings you didn't act on and why. If a finding shows the goal can't be met as written, reply with only a GOAL QUESTION: line instead.`,
    "",
    review.findings || "(No findings were given.)",
  ].join("\n");
}

/** A GitHub account as the REST API names it. */
interface GitHubUser {
  login?: string;
  type?: string;
}

/** An event on a pull request's timeline, as far as asking Copilot to review goes. */
interface TimelineEvent {
  event?: string;
  /** The commit a `committed` event pushed. */
  sha?: string;
  /** The commit a review or a force-push was of. */
  commit_id?: string;
  /** Who a `review_requested` or `review_request_removed` event is about. */
  requested_reviewer?: GitHubUser;
  /** Who left a `reviewed` event's review. */
  user?: GitHubUser;
}

/** Whether an account is Copilot's own bot as GitHub lists it among those asked to review. */
const isCopilotRequested = (user: GitHubUser | undefined): boolean =>
  user?.login === COPILOT_REQUESTED && user.type === "Bot";

/**
 * Whether a pull request's timeline, oldest event first, shows Copilot asked to review it since
 * commit `sha` was pushed, and not since unasked or answered with a review. A request from before
 * the push, or a timeline without the commit, doesn't count.
 */
function copilotPending(events: TimelineEvent[], sha: string): boolean {
  const pushed = events.findLastIndex((event) => event.sha === sha || event.commit_id === sha);
  if (pushed === -1) return false;
  let pending = false;
  for (const event of events.slice(pushed + 1)) {
    if (event.event === "review_requested" && isCopilotRequested(event.requested_reviewer)) {
      pending = true;
    } else if (
      (event.event === "review_request_removed" && isCopilotRequested(event.requested_reviewer)) ||
      (event.event === "reviewed" && isCopilotRequested(event.user))
    ) {
      pending = false;
    }
  }
  return pending;
}

/**
 * Sends the comments Copilot left in its review of the pull request to the agent, which then
 * replies as `then` asks: by default, with the full pull request description.
 */
export function copilotFixPrompt(
  comments: CopilotComment[],
  then = "Then reply again with only the full pull request description, saying which comments you didn't act on and why.",
): string {
  return [
    `GitHub Copilot reviewed the pull request and left ${comments.length === 1 ? "this comment" : `these ${comments.length} comments`}. Fix what each correct one points out and commit. Leave the code as it is for any you disagree with. ${then}`,
    ...comments.flatMap((comment, index) => [
      "",
      `Comment ${index + 1}, on \`${comment.path}\`${comment.line === null ? "" : ` line ${comment.line}`}:`,
      "",
      head(comment.body.trim(), MAX_COPILOT_COMMENT) || "(No text.)",
    ]),
  ].join("\n");
}

/**
 * Whether Copilot can review on the credits GitHub's `copilot_internal/user` reports: "used-up"
 * when none are left and it says extra spending is off. Null when the reply doesn't say.
 */
export function copilotCredits(text: string): "available" | "used-up" | null {
  let credits: unknown;
  try {
    const body = JSON.parse(text) as { quota_snapshots?: { premium_interactions?: unknown } };
    credits = body?.quota_snapshots?.premium_interactions;
  } catch {
    return null;
  }
  if (!credits || typeof credits !== "object") return null;
  const quota = credits as Record<string, unknown>;
  if (quota.unlimited === true || quota.overage_permitted === true) return "available";
  const remaining = quota.remaining ?? quota.quota_remaining;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return null;
  if (remaining > 0) return "available";
  // Only a reply that says extra spending is off shows the credits can't stretch further.
  return quota.overage_permitted === false ? "used-up" : null;
}

/**
 * Lockfiles, by name in any folder. A judge can't check them against a goal, and one new
 * dependency can add thousands of their lines, so the goal check leaves them out.
 */
const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
];

/**
 * Pathspecs for what the goal check leaves out: lockfiles, and files the repo's `.gitattributes`
 * marks generated or without a diff. They're patterns rather than a list of paths, so a build
 * that adds thousands of generated files can't make git's command line too long.
 */
const LEFT_OUT_PATHSPECS = [
  ...LOCKFILES.map((name) => `:(exclude,glob)**/${name}`),
  ":(exclude,attr:linguist-generated)",
  ":(exclude,attr:linguist-generated=true)",
  ":(exclude,attr:-diff)",
];

/** Why a file is left out of the goal check's diff. */
export type LeftOutWhy = "lockfile" | "generated" | "no diff";

/** A changed file left out of the goal check's diff, with its lines; null for a binary file. */
export interface LeftOutFile {
  path: string;
  added: number | null;
  removed: number | null;
  why: LeftOutWhy;
}

/** The diff the goal check reads, and the changed files it leaves out. */
export interface GoalDiff {
  diff: string;
  leftOut: LeftOutFile[];
}

/** Runs git in the checkout the diff is taken in, with `input` on its stdin. */
export type GitIn = (args: string[], input?: string) => Promise<string>;

/**
 * The diff of `range`, such as `origin/main...<sha>`, that the goal check reads: without
 * lockfiles or files the repo's `.gitattributes` marks `linguist-generated` or `-diff`, which it
 * lists with their lines from `git diff --numstat` instead. Attributes are read as git reads them
 * in the checkout, so the list and the diff always leave out the same files.
 */
export async function goalDiff(git: GitIn, range: string): Promise<GoalDiff> {
  const counts = new Map<string, { added: number | null; removed: number | null }>();
  // With -z and no renames, each file is "added<TAB>removed<TAB>path" and a NUL; "-" when binary.
  const numstat = await git(["diff", "--numstat", "-z", "--no-renames", range]);
  for (const record of numstat.split("\0")) {
    const [added, removed, file] = record.split("\t");
    if (!file || added === undefined || removed === undefined) continue;
    counts.set(file, {
      added: added === "-" ? null : Number(added),
      removed: removed === "-" ? null : Number(removed),
    });
  }
  const why = new Map<string, LeftOutWhy>();
  const rest: string[] = [];
  for (const file of counts.keys()) {
    if (LOCKFILES.includes(file.slice(file.lastIndexOf("/") + 1))) why.set(file, "lockfile");
    else rest.push(file);
  }
  if (rest.length) {
    const fields = (
      await git(
        ["check-attr", "-z", "--stdin", "linguist-generated", "diff"],
        `${rest.join("\0")}\0`,
      )
    ).split("\0");
    for (let index = 0; index + 2 < fields.length; index += 3) {
      const [file, attribute, value] = fields.slice(index, index + 3) as [string, string, string];
      if (attribute === "linguist-generated" && (value === "set" || value === "true")) {
        why.set(file, "generated");
      } else if (attribute === "diff" && value === "unset" && !why.has(file)) {
        why.set(file, "no diff");
      }
    }
  }
  const leftOut = [...counts]
    .filter(([file]) => why.has(file))
    .map(([file, lines]) => ({ path: file, ...lines, why: why.get(file) as LeftOutWhy }));
  return { diff: await git(["diff", range, "--", ...LEFT_OUT_PATHSPECS]), leftOut };
}

const LEFT_OUT_REASONS: Record<LeftOutWhy, string> = {
  lockfile: "a lockfile",
  generated: "marked linguist-generated in .gitattributes",
  "no diff": "marked -diff in .gitattributes",
};

/** One line on a file left out of the goal check's diff: its lines, and why. */
function leftOutLine(file: LeftOutFile): string {
  const lines =
    file.added === null || file.removed === null
      ? "binary"
      : `+${file.added} -${file.removed} lines`;
  return `- \`${file.path}\`: ${lines}, ${LEFT_OUT_REASONS[file.why]}`;
}

/** What the model that judges the build against its goal is asked. */
export function goalCheckPrompt(input: {
  repo: string;
  issue: Issue;
  goal: string;
  checks: string[];
  diff: string;
  /** Changed files left out of the diff, which the judge is told about. */
  leftOut?: LeftOutFile[];
  /** The last verdict on this work, whose findings the judge goes through again. */
  previous?: Review | null;
  /**
   * The commit last judged to meet the goal, when the diff changed since, such as for Copilot's
   * comments or to take in the base, with the changes since it; null when they're too large.
   */
  metAt?: { sha: string; changes: string | null } | null;
}): string {
  const { repo, issue, goal, checks, diff, leftOut = [], previous, metAt } = input;
  const background = withoutGoal(issue.body);
  const earlier = previous && previous.verdict !== "none" ? previous : null;
  return [
    `Check whether a pull request that an AI agent made meets its goal. The goal was agreed for GitHub issue #${issue.number} in ${repo}, and the issue is background.${checks.length ? ` The repo's checks (${quoted(checks)}) pass.` : ""}`,
    "",
    "For each point of the goal, decide whether this diff meets it. A real bug in the change, or a test weakened, skipped or deleted to get the checks to pass, also means the goal isn't met. Ignore style and naming unless they cause a bug, and don't ask for anything the goal doesn't.",
    "",
    "Start your answer with one line that is exactly VERDICT: MET, VERDICT: NOT MET or VERDICT: IMPOSSIBLE, then list your findings, most important first. For NOT MET, name each point that isn't met and what's missing. Use IMPOSSIBLE only when the goal can't be met as written, because it contradicts itself or the code or needs a decision only its author can make, and say what in the goal has to change. Never use it because the work is unfinished.",
    ...(earlier
      ? [
          "",
          earlier.verdict !== "unmet"
            ? `An earlier check of this pull request, by ${earlier.reviewer ?? "another model"}, gave VERDICT: ${earlier.verdict.toUpperCase()}. For each of its findings, say whether it still holds.`
            : `An earlier check of this pull request, by ${earlier.reviewer ?? "another model"}, gave VERDICT: NOT MET, and the agent was asked to fix what it found. For each of its findings, say whether it's met now.`,
          "Still judge every point of the goal against the whole diff, not only those findings. You may raise a finding the earlier check didn't, but only for a real bug or a point of the goal that isn't met.",
        ]
      : []),
    ...(metAt
      ? [
          "",
          `The goal was judged met at commit ${metAt.sha}. Since then the diff changed, to work through GitHub Copilot's review or to take in work merged into the base. Look hardest at those changes, which come before the whole diff below.`,
        ]
      : []),
    "",
    "Goal:",
    "",
    goal,
    "",
    `Issue #${issue.number}: ${issue.title}`,
    "",
    background || "(The issue says nothing beyond its goal.)",
    ...(earlier
      ? [
          "",
          "The earlier check's findings:",
          "",
          head(earlier.findings, MAX_EARLIER_FINDINGS) || "(It gave none.)",
        ]
      : []),
    ...(metAt
      ? [
          "",
          `Changes since ${metAt.sha}:`,
          "",
          metAt.changes === null
            ? "(Too large to show beside the whole diff, so judge the whole diff.)"
            : fenced(metAt.changes, "diff"),
        ]
      : []),
    "",
    "The diff:",
    "",
    fenced(diff, "diff"),
    ...(leftOut.length
      ? [
          "",
          "Left out of the diff, since they can't be checked against a goal. They changed, so don't count them as missing:",
          "",
          ...leftOut.map(leftOutLine),
        ]
      : []),
  ].join("\n");
}

const VERDICTS: Record<string, "met" | "unmet" | "impossible"> = {
  MET: "met",
  "NOT MET": "unmet",
  UNMET: "unmet",
  IMPOSSIBLE: "impossible",
};

const VERDICT_LINE =
  /^[\s>*_#-]*VERDICT\s*:\s*[*_]*\s*(MET|NOT[\s_-]+MET|UNMET|IMPOSSIBLE)\s*[*_.]*\s*$/i;

/**
 * A reviewer's verdict on the goal and its findings, or null unless its first line is exactly a
 * verdict, as the prompt asks, so a verdict quoted further down is never the one read.
 */
export function parseVerdict(
  text: string,
): { verdict: "met" | "unmet" | "impossible"; findings: string } | null {
  const trimmed = text.trim();
  const lineEnd = trimmed.indexOf("\n");
  const match = VERDICT_LINE.exec(lineEnd === -1 ? trimmed : trimmed.slice(0, lineEnd));
  if (!match) return null;
  const word = (match[1] as string).toUpperCase().replace(/[\s_-]+/, " ");
  return {
    verdict: VERDICTS[word] ?? "unmet",
    findings: lineEnd === -1 ? "" : trimmed.slice(lineEnd + 1).trim(),
  };
}

/** Existing test files a diff changed, renamed or deleted, from `git diff -z --name-status`. */
export function testFileChanges(nameStatus: string): string[] {
  const changes: string[] = [];
  for (const { status, from, to } of fileChanges(nameStatus)) {
    const kind = status.charAt(0);
    if (!"MDR".includes(kind) || !TEST_FILE.test(from.replaceAll("\\", "/"))) continue;
    changes.push(to ? `${kind} ${from} → ${to}` : `${kind} ${from}`);
  }
  return changes;
}

/** Text as one line of Markdown code, whatever it holds: file names may have backticks or breaks. */
function codeSpan(text: string): string {
  const line = text.replace(/\p{Cc}/gu, (char) => encodeURIComponent(char));
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = longest ? " " : "";
  return `${fence}${pad}${line}${pad}${fence}`;
}

/** Characters that end a path written in text or a Markdown link. */
const PATH_END = "\\s)\\]>\"'`<";
/** Characters a path may follow: any other makes it part of something longer, such as a URL. */
const PATH_START = "\\s(\\[{<>\"'`*|,;";
/** A line number after a path, or a range of them. */
const PATH_LINE = /(?::|#L)(\d+)(?:-L?(\d+))?(?::\d+)?$/;

/** The place in a file that a link names: letters, digits, _ and - in any script, or escapes. */
const FRAGMENT = /#(?:[\p{L}\p{M}\p{N}_-]|%[\da-f]{2})+$/iu;

/** One folder or file name with its escapes, such as %20, undone. */
function unescaped(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    // A stray % stays as written.
    return name;
  }
}

/**
 * The agent's text with every link to, or mention of, a file in the build's worktree made to point
 * into the repo instead. A path on the machine that built it opens nowhere on GitHub and shows
 * where your files live. A link's target becomes the file on GitHub at commit `sha`, with a line
 * number as an anchor; any other mention becomes the file's path in the repo. Either kind of
 * slash, a `file://` URL and spaces written as %20 are all recognised.
 */
export function repoLinks(text: string, worktree: string, repo: string, sha: string): string {
  // As given, not resolved: it is already absolute, and resolving a POSIX path on Windows would
  // add a drive letter it never had.
  const parts = worktree
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((part) =>
      part
        .split(" ")
        .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("(?: |%20)"),
    );
  // A path that starts at the root starts with its slash, so "home/me" isn't "/home/me".
  const slash = /^[\\/]/.test(worktree) ? "[\\\\/]{1,2}" : "[\\\\/]?";
  const pattern = new RegExp(
    // The worktree, then a path inside it or nothing, starting and ending where a path does: one
    // inside a longer path isn't matched, or a folder whose name only starts the same, such as a
    // later attempt's.
    `(?<=^|[${PATH_START}]|\\]:)(?:file:\\/\\/[\\\\/]*|${slash})${parts.join("[\\\\/]+")}((?:[\\\\/][^${PATH_END}]*)?)(?![^${PATH_END}])`,
    "gi",
  );
  return text.replace(pattern, (match, captured: string, offset: number) => {
    // Punctuation that ends a sentence isn't part of the path.
    const trailing = /[.,;:!?]+$/.exec(captured)?.[0] ?? "";
    const rest = captured
      .slice(0, captured.length - trailing.length)
      .replace(/^[\\/]+/, "")
      .replaceAll("\\", "/");
    // Taken off before the file's name is unescaped, so nothing in the name is read as one.
    const line = PATH_LINE.exec(rest);
    const suffix = line?.[0] ?? FRAGMENT.exec(rest)?.[0] ?? "";
    const names = rest
      .slice(0, rest.length - suffix.length)
      .split("/")
      .map(unescaped);
    const inRepo = names.join("/");
    // A link's target follows `](`, `]:` or `<`, with any space between, or one line's end.
    const before = text.slice(0, offset);
    const isTarget =
      before.endsWith("<") ||
      /^\][(:][^\S\n]*\n?[^\S\n]*$/.test(before.slice(Math.max(0, before.lastIndexOf("]"))));
    if (!isTarget) return `${inRepo || "."}${suffix}${trailing}`;
    const where = inRepo ? `blob/${sha}/${names.map(encodeURIComponent).join("/")}` : `tree/${sha}`;
    const anchor = line ? `#L${line[1]}${line[2] ? `-L${line[2]}` : ""}` : suffix;
    return `https://github.com/${repo}/${where}${anchor}${trailing}`;
  });
}

const CHECK_LABELS = { passed: "Passed", failed: "Failed", skipped: "Not run" };

const VERDICT_LABELS = {
  met: "Goal met",
  unmet: "Goal not met",
  impossible: "Goal can't be met as written",
};

/** What a pull request's description has between the agent's part and autopilot's. */
const AUTOPILOT_PART = "\n---\n\n## Autopilot\n";

/** The agent's part of a pull request's description that `prBody` wrote. */
export function agentPart(body: string): string {
  const text = body.replace(/\r\n/g, "\n");
  const end = text.indexOf(AUTOPILOT_PART);
  return (end === -1 ? text : text.slice(0, end)).trim();
}

/** The pull request's description: the agent's, then the goal and what autopilot checked. */
export function prBody(input: {
  issue: number;
  description: string;
  goal: string;
  checks: CheckResult[];
  review: Review | null;
  testChanges: string[];
  models: string[];
  rounds: number;
  fixRounds: number;
  failure: string | null;
}): string {
  const { issue, goal, checks, review, testChanges, models, rounds, fixRounds, failure } = input;
  let description = input.description.trim() || "(The agent gave no description.)";
  const closes = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${issue}\\b`, "i");
  if (!closes.test(description)) description = `Closes #${issue}\n\n${description}`;
  if (description.length > MAX_BODY / 2) {
    description = `${description.slice(0, MAX_BODY / 2)}\n\n(The rest of the description was cut.)`;
  }

  const lines = [`${description}\n${AUTOPILOT_PART}`];
  if (failure) lines.push(`**Needs you:** ${failure}`, "");
  lines.push(
    `Built by Model Switchboard autopilot with ${models.join(", ") || "an unknown model"}, using ${rounds} of ${fixRounds} fix rounds.`,
    "",
    "### Goal",
    "",
    head(goal.trim(), 10_000)
      .split("\n")
      .map((line) => `> ${line}`.trimEnd())
      .join("\n"),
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
  lines.push("", "### Goal check", "");
  if (!review) lines.push("Not checked.");
  else if (review.verdict === "none") lines.push(`Not checked: ${review.findings}`);
  else {
    lines.push(`**${VERDICT_LABELS[review.verdict]}**, judged by ${review.reviewer}.`);
    if (review.findings) lines.push("", head(review.findings, 10_000));
  }
  lines.push("", "### Existing tests changed", "");
  if (!testChanges.length) lines.push("None.");
  for (const change of testChanges) lines.push(`- ${codeSpan(change)}`);
  return lines.join("\n").slice(0, MAX_BODY);
}

/** A labelled issue's text, labels and history, read together so none is older than the rest. */
const LABELLED_ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      title body url state lastEditedAt
      labels(first: 100) { nodes { name } }
      labeled: timelineItems(last: 100, itemTypes: [LABELED_EVENT]) {
        nodes { ... on LabeledEvent { createdAt label { name } actor { __typename login } } }
      }
      edits: userContentEdits(first: 100) {
        pageInfo { hasNextPage }
        nodes { editedAt editor { __typename login } }
      }
      renames: timelineItems(last: 100, itemTypes: [RENAMED_TITLE_EVENT]) {
        pageInfo { hasPreviousPage }
        nodes { ... on RenamedTitleEvent { createdAt actor { __typename login } } }
      }
    }
  }
}`;

interface GitHubActor {
  __typename: string;
  login: string;
}

/** What LABELLED_ISSUE_QUERY returns for an issue. */
interface LabelledIssueAnswer {
  title: string;
  body: string;
  url: string;
  state: string;
  lastEditedAt: string | null;
  labels: { nodes: { name: string }[] };
  labeled: { nodes: { createdAt: string; label: { name: string }; actor: GitHubActor | null }[] };
  edits: {
    pageInfo: { hasNextPage: boolean };
    nodes: { editedAt: string; editor: GitHubActor | null }[];
  };
  renames: {
    pageInfo: { hasPreviousPage: boolean };
    nodes: { createdAt: string; actor: GitHubActor | null }[];
  };
}

/** Reads GitHub's answer about a labelled issue. Throws when any of its history is missing. */
function readLabelledIssue(answer: string, number: number): LabelledIssue {
  const act = (who: GitHubActor | null, when: string): IssueAct => {
    const at = Date.parse(when);
    if (Number.isNaN(at)) throw new Error("a change has no time");
    // An app's login lacks the [bot] it has everywhere else, and could pass for a person's.
    const login = who && (who.__typename === "Bot" ? `${who.login}[bot]` : who.login);
    return { login, at };
  };
  try {
    const { data } = JSON.parse(answer) as {
      data: { repository: { issue: LabelledIssueAnswer } };
    };
    const found = data.repository.issue;
    const labels = found.labels.nodes.map((label) => label.name);
    const added = found.labeled.nodes.filter((event) => event.label.name === LABELS.ready.name);
    const last = added.at(-1);
    const labelled = last ? act(last.actor, last.createdAt) : null;
    const edits = found.edits.nodes.map((edit) => act(edit.editor, edit.editedAt));
    const renames = found.renames.nodes.map((event) => act(event.actor, event.createdAt));
    // GitHub's times are whole seconds, so a change in the label's own second counts as after it.
    const since = (entry: IssueAct) => entry.at >= (labelled?.at ?? 0);
    if (
      found.lastEditedAt &&
      since(act(null, found.lastEditedAt)) &&
      !edits.some((edit) => since(edit))
    ) {
      throw new Error("its last edit isn't in it");
    }
    return {
      issue: { number, title: found.title, body: found.body, url: found.url },
      ready: labels.includes(LABELS.ready.name) && found.state === "OPEN",
      labelled,
      changes: [
        ...edits.filter(since).map((edit) => ({ ...edit, what: "description" as const })),
        ...renames.filter(since).map((rename) => ({ ...rename, what: "title" as const })),
      ],
      more:
        (found.edits.pageInfo.hasNextPage && edits.every(since)) ||
        (found.renames.pageInfo.hasPreviousPage && renames.every(since)),
    };
  } catch (error) {
    throw new Error(`couldn't read the edit history of #${number}: ${message(error)}`, {
      cause: error,
    });
  }
}

/** Whether a GitHub login is on a list, ignoring case. */
const isOneOf = (login: string | null, list: string[]) =>
  login !== null && list.some((entry) => entry.toLowerCase() === login.toLowerCase());

/**
 * Builds issues labelled `autopilot: ready` into pull requests, working toward a goal you agreed.
 * An issue without a Goal section gets one drafted into it and comes back to you to refine; you
 * label it ready again to start the build. Each build is an ordinary agent session in its own
 * worktree, held so only autopilot can send to it; the dashboard then runs the repo's checks, has
 * a model that didn't build it judge the diff against the goal, sends failures and unmet points back
 * to the agent, and opens the PR from exactly the commit that was checked and judged. A goal that
 * can't be met as written, or isn't met when the rounds run out, comes back to you to refine, and
 * the next build carries on from the same branch. It never merges.
 */
export class Autopilot {
  private readonly deps: AutopilotDeps;
  private readonly config: AutopilotConfig;
  private readonly state: StateFile | null;
  private saved: Saved;
  /** Builds in progress, by id. */
  private readonly running = new Map<string, Promise<void>>();
  private readonly repos = new Map<string, Promise<RepoInfo>>();
  /** Each repo's last pull request to be opened or merged, which the next one waits for. */
  private readonly landing = new Map<string, Promise<unknown>>();
  private viewer: string | null = null;
  /** Model Switchboard's own repo on GitHub, where autopilot never merges, once it's known. */
  private ownName: string | null = null;
  /** Handing back builds a restart cut short; nothing starts until it's done. */
  private recovering: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling: Promise<void> | null = null;
  private lastPollAt: number | null = null;
  private error: string | null = null;
  private readonly controller = new AbortController();
  /** Each build's issue update in flight, so two callers never send the same one twice. */
  private readonly delivering = new Map<string, Promise<boolean>>();
  /** Until when each repo, by lowercase name, isn't asked for Copilot's review again. */
  private readonly copilotQuiet = new Map<string, number>();
  /** Hand-backs a model is laying out as options, so none is asked for twice at once. */
  private readonly advising = new Map<Build, Promise<void>>();

  constructor(deps: AutopilotDeps) {
    this.deps = deps;
    this.config = deps.config;
    this.state = deps.file ? new StateFile(deps.file) : null;
    this.saved = this.load();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private load(): Saved {
    const empty: Saved = {
      paused: false,
      maxPerDay: null,
      started: [],
      builds: [],
      tracksBuilders: true,
      advises: true,
    };
    const data = this.state?.read() ?? null;
    if (!this.state || data === null) return empty;
    // Your pause and cap may have been in what's lost, so nothing starts until you resume it.
    if (data === "damaged") return { ...empty, paused: true, pausedByDamage: true };
    const { paused, started, builds } = data;
    const maxPerDay = data.maxPerDay ?? null;
    const damaged = [
      typeof paused !== "boolean" && "paused",
      maxPerDay !== null && !validCap(maxPerDay) && "maxPerDay",
      !isListOf(started, Number.isFinite) && "started",
      !Array.isArray(builds) && "builds",
    ].filter((field) => field !== false);
    if (damaged.length) {
      const lost = Array.isArray(builds) ? 0 : "all";
      this.state.damaged(`has a damaged ${damaged.join(", ")}`, lost);
    }
    // Worked out once, as the file is first read: a model that starts later says nothing about
    // the ones before it, so builders that can't be known now stay unknown. Files from before
    // builders were recorded have their models' labels, and makers or nothing.
    const builders = (build: SavedBuild): string[] | null => {
      if (data.tracksBuilders) return build.builders ?? null;
      if (build.makers === null) return null;
      if (!build.models.length) return data.tracksMakers ? [] : null;
      return this.buildersOf(build.models);
    };
    return {
      paused: paused === true || damaged.length > 0,
      pausedByDamage: paused === true ? data.pausedByDamage === true : damaged.length > 0,
      maxPerDay: validCap(maxPerDay) ? maxPerDay : null,
      started: Array.isArray(started) ? started.filter(Number.isFinite) : [],
      // Builds saved before handoffs were retried, goals or builders lack those fields.
      builds: this.state
        .entries(Array.isArray(builds) ? builds : [], "build", isBuild)
        .map((saved) => {
          // Makers were what an older file had in place of builders, and aren't kept.
          const build: SavedBuild = { ...saved };
          delete build.makers;
          return {
            ...build,
            reuse: build.reuse ?? null,
            pending: build.pending ?? null,
            handback: build.handback ?? null,
            cleanup: build.cleanup ?? false,
            builders: builders(saved),
            // Hand-backs from before options aren't all laid out at once on the first start.
            advice: data.advises ? build.advice : (build.advice ?? null),
          };
        }),
      tracksBuilders: true,
      advises: true,
    };
  }

  private save(): void {
    const day = this.now() - DAY_MS;
    this.saved.started = this.saved.started.filter((time) => time > day);
    // Old entries drop off, but never one in progress or with an issue update still to make.
    // Old entries drop off, but never one in progress, with an issue update still to make, or
    // with work on its branch that the next build of its issue carries on from.
    this.saved.builds = this.saved.builds.filter(
      (build, index) =>
        index < MAX_KEPT ||
        ACTIVE.includes(build.state) ||
        build.pending ||
        build.cleanup ||
        resumable(build),
    );
    // Nothing is judged again after a verdict no build carries on from.
    for (const build of this.saved.builds) {
      if (!ACTIVE.includes(build.state) && !resumable(build)) delete build.lastVerdict;
    }
    try {
      this.state?.write(this.saved);
    } catch (error) {
      console.error("Could not save autopilot state:", error);
    }
  }

  private update(build: Build, changes: Partial<Build>): void {
    Object.assign(build, changes, { updatedAt: this.now() });
    this.save();
  }

  /**
   * Hands back builds a restart cut short, then checks GitHub on the configured interval. With
   * polling off this still runs, since builds asked for with `buildIssue` need both.
   */
  async start(): Promise<void> {
    this.recovering = this.recover();
    await this.recovering;
    // Hand-backs whose options a restart cut short.
    for (const build of this.saved.builds) this.advise(build);
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.config.pollMs);
    this.timer.unref();
  }

  /**
   * Stops polling, checks and reviews, for shutdown. From here no build sends another prompt or
   * runs another command, and builds in progress are left for the next start to hand back.
   * Agent runs stop with their sessions.
   */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.controller.abort();
  }

  private get stopping(): boolean {
    return this.controller.signal.aborted;
  }

  /** Ends a build partway when the dashboard shuts down, before it does anything else. */
  private live(): void {
    if (this.stopping) throw new Error("The dashboard is shutting down");
  }

  /** Waits `ms`, or throws once the dashboard starts shutting down. */
  private async sleep(ms: number): Promise<void> {
    const { signal } = this.controller;
    await (this.deps.sleep ?? ((wait, abort) => delay(wait, undefined, { signal: abort })))(
      ms,
      signal,
    );
    this.live();
  }

  /** Whether a build still has this session to seal, such as after a restart cut it short. */
  holds(sessionId: string): boolean {
    return this.saved.builds.some(
      (build) => build.sessionId === sessionId && (ACTIVE.includes(build.state) || build.cleanup),
    );
  }

  /** Resolves once no build is in progress, and no hand-back is being laid out as options. */
  async idle(): Promise<void> {
    while (this.running.size || this.advising.size) {
      await Promise.all([...this.running.values(), ...this.advising.values()]);
    }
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
      maxPerDay: this.maxPerDay,
      pausedByDamage: this.saved.pausedByDamage ?? false,
      damage: this.state?.damage ?? null,
      builds: this.withTokens(structuredClone(this.saved.builds)),
    };
  }

  /** Each build with what the ledger has for it, read in one query. */
  private withTokens(builds: Build[]): BuildEntry[] {
    const rows = this.deps.ledger?.jobUsage(builds.map(buildJob)) ?? [];
    return builds.map((build) => {
      const job = buildJob(build);
      const entry = { ...build, tokens: summarize(rows.filter((row) => row.job === job)) };
      delete entry.lastVerdict;
      return entry;
    });
  }

  /** Pausing stops new builds from starting; those in progress finish. */
  setPaused(paused: boolean): AutopilotView {
    this.saved.paused = paused;
    if (!paused) this.saved.pausedByDamage = false;
    this.save();
    return this.view();
  }

  /**
   * Sets your cap on builds a day, in place of the config's until you set it back to that. It
   * counts from the next build.
   */
  setMaxPerDay(cap: number): AutopilotView {
    if (!validCap(cap)) throw new RangeError(`Give a whole number from 1 to ${MAX_PER_DAY}`);
    this.saved.maxPerDay = cap === this.config.maxPerDay ? null : cap;
    this.save();
    return this.view();
  }

  /**
   * Takes a finished build off the list, such as one whose repo or pull request you dealt with
   * yourself. Nothing on GitHub changes. A build still in progress, with an issue update still to
   * make or with its worktree still to close can't be removed, since autopilot isn't done with it.
   * A build the next one of its issue would go on from is forgotten, so that one starts over.
   */
  remove(id: string): AutopilotView {
    const build = this.saved.builds.find((entry) => entry.id === id);
    if (!build) throw new RangeError(`There's no build ${id} to remove`);
    if (this.running.has(id) || ACTIVE.includes(build.state)) {
      throw new RangeError(`#${build.issue} is still being built; remove it once it stops`);
    }
    if (build.pending) {
      throw new RangeError(
        `#${build.issue} still has an update to make on GitHub; remove it once that's done`,
      );
    }
    if (build.cleanup) {
      throw new RangeError(
        `#${build.issue}'s worktree and session are still to be closed; remove it once they are`,
      );
    }
    this.saved.builds = this.saved.builds.filter((entry) => entry !== build);
    this.save();
    return this.view();
  }

  /**
   * Labels an issue handed back to you ready again, which starts its next build, for an option
   * that takes nothing else. `startedAt` is the build whose options you saw, and the option is
   * looked up in what was saved for it. GitHub failing leaves the label to the next check.
   */
  async labelReady(id: string, startedAt: unknown, option: unknown): Promise<AutopilotView> {
    const build = this.saved.builds.find((entry) => entry.id === id);
    const back = build && HANDED_BACK.some((state) => state === build.state);
    if (!back || build.startedAt !== startedAt) {
      throw new RangeError(`#${id.split("#").at(-1)} isn't handed back to you any more`);
    }
    if (build.relabel === "done") throw new RangeError(`#${build.issue} is already labelled ready`);
    if (build.pending) {
      throw new RangeError(`#${build.issue} still has an update to make on GitHub`);
    }
    if (!build.advice?.options.some((entry, at) => at === option && entry.action === "ready")) {
      throw new RangeError(`That isn't an option that only labels the issue ready`);
    }
    this.update(build, {
      relabel: "asked",
      handoffError: null,
      pending: { label: LABELS.ready.name, comment: null },
    });
    await this.deliver(build);
    if (build.relabel === "refused") {
      throw new RangeError(build.handoffError ?? `#${build.issue} wasn't labelled ready`);
    }
    return this.view();
  }

  private get maxPerDay(): number {
    return this.saved.maxPerDay ?? this.config.maxPerDay;
  }

  private startedToday(): number {
    const day = this.now() - DAY_MS;
    return this.saved.started.filter((time) => time > day).length;
  }

  /** Whether a new build may start now: not paused or stopping, and within your caps. */
  private canLaunch(): boolean {
    return (
      !this.saved.paused &&
      !this.stopping &&
      this.running.size < this.config.maxRunning &&
      this.startedToday() < this.maxPerDay
    );
  }

  /**
   * Retries issue updates that failed earlier and follows open pull requests to a merge or close
   * on GitHub, then, when polling is on and not paused, checks every repo for ready issues and
   * starts what the caps allow. One check at a time.
   */
  poll(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.polling ??= this.pollAll().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async pollAll(): Promise<void> {
    await this.recovering;
    const errors: string[] = [];
    for (const build of this.saved.builds.filter((entry) => entry.pending)) {
      if (!(await this.deliver(build))) {
        errors.push(`#${build.issue}: couldn't update the issue yet (${build.handoffError})`);
      }
    }
    await this.followPrs();
    if (this.config.enabled && !this.saved.paused) {
      for (const repo of this.config.repos) {
        try {
          await this.pollRepo(repo);
        } catch (error) {
          errors.push(`${folderName(repo.folder)}: ${message(error)}`);
        }
      }
    }
    if (this.stopping) return;
    this.lastPollAt = this.now();
    this.error = errors.join("\n") || null;
  }

  /**
   * Moves builds out of "PR open" once their pull request is merged or closed on GitHub, such as
   * by you. Only the dashboard's record changes: the issue's labels and comments stay as they are.
   * A lookup that fails leaves the build as it is, for the next poll to try again.
   */
  private async followPrs(): Promise<void> {
    for (const build of this.saved.builds.filter((entry) => entry.state === "pr-open")) {
      const prUrl = build.prUrl;
      if (!prUrl || this.stopping) continue;
      let state: string;
      try {
        state = await this.prState(prUrl, build.folder);
      } catch {
        continue;
      }
      // Something else may have moved the build on while GitHub answered.
      if (build.state !== "pr-open") continue;
      if (state === "MERGED") {
        this.update(build, { state: "merged", note: "The pull request was merged on GitHub" });
      } else if (state === "CLOSED") {
        // The next build of the issue starts over rather than going on with a closed pull request.
        this.update(build, {
          state: "skipped",
          reuse: null,
          note: "The pull request was closed on GitHub without merging",
        });
      }
    }
  }

  private async pollRepo(repo: AutopilotRepo): Promise<void> {
    if (!this.canLaunch()) return;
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
        // gh lists the newest first, so past the limit the oldest would never be seen. A list by
        // label is a search already, so this only orders it: the filters above still apply.
        "--search",
        "sort:created-asc",
        "--limit",
        "50",
      ],
      repo.folder,
    );
    const issues = (JSON.parse(listed) as Issue[]).sort((a, b) => a.number - b.number);
    for (const issue of issues) {
      if (!this.canLaunch()) return;
      if (!this.mayStart(`${info.name}#${issue.number}`)) continue;
      // Its text and its history come in one answer, so what is checked is what gets built.
      const now = await this.labelledIssue(info, issue.number, repo.folder);
      const why = now.ready ? await this.whyNot(now, repo.folder) : null;
      // Those lookups take a moment: a pause or shutdown since then wins, and so does a draft
      // that finished meanwhile or a ready label that is gone.
      if (!this.canLaunch()) return;
      const id = `${info.name}#${issue.number}`;
      if (!now.ready || !this.mayStart(id)) continue;
      if (why) {
        await this.skip(info, repo, now.issue, why);
        continue;
      }
      const held = await this.heldForJudge(id, info, repo, now.issue);
      if (!held && this.canLaunch() && this.mayStart(id)) void this.launch(info, repo, now.issue);
    }
  }

  /**
   * The issue's last record, if its next build would only find no model to judge it again, after
   * noting that it waits for one. Null when the build can start.
   */
  private async heldForJudge(
    id: string,
    info: RepoInfo,
    repo: AutopilotRepo,
    issue: Issue,
  ): Promise<Build | null> {
    const last = this.saved.builds.find((entry) => entry.id === id && resumable(entry));
    if (!last?.noJudge) return null;
    const why = await this.judgeWaits(last, info, repo, issue);
    return why ? this.waitForJudge(last, why) : null;
  }

  /**
   * Whether an issue may start now: it isn't already running, and its labels show where it is.
   * A drafted goal keeps the ready label until GitHub takes the move to refine-goal, and mustn't
   * be built before you refine it.
   */
  private mayStart(id: string): boolean {
    if (this.running.has(id)) return false;
    return !this.saved.builds.some((build) => build.id === id && (build.pending || build.cleanup));
  }

  /** The issue as GitHub has it now, and whether it is open and labelled ready. */
  private async issueNow(
    info: Pick<RepoInfo, "name">,
    number: number,
    folder: string,
  ): Promise<{ issue: Issue; ready: boolean; open: boolean; labels: string[] }> {
    const data = JSON.parse(
      await this.gh(
        [
          "issue",
          "view",
          String(number),
          "--repo",
          info.name,
          "--json",
          "number,title,body,url,labels,state",
        ],
        folder,
      ),
    ) as Partial<Issue> & { labels?: { name: string }[]; state?: string };
    const issue: Issue = {
      number,
      title: data.title ?? "",
      body: data.body ?? "",
      url: data.url ?? "",
    };
    const labels = (data.labels ?? []).map((label) => label.name);
    const open = data.state?.toUpperCase() === "OPEN";
    return { issue, ready: labels.includes(LABELS.ready.name) && open, open, labels };
  }

  /** Looked up once per repo, also when two builds ask at the same time. */
  private repoInfo(repo: AutopilotRepo): Promise<RepoInfo> {
    const key = `${repo.folder}\n${repo.base ?? ""}`;
    const known = this.repos.get(key);
    if (known) return known;
    const looking = this.lookUpRepo(repo);
    this.repos.set(key, looking);
    looking.catch(() => this.repos.delete(key));
    return looking;
  }

  private async lookUpRepo(repo: AutopilotRepo): Promise<RepoInfo> {
    const data = JSON.parse(
      await this.gh(["repo", "view", "--json", "nameWithOwner,defaultBranchRef"], repo.folder),
    ) as { nameWithOwner?: string; defaultBranchRef?: { name?: string } | null };
    const name = data.nameWithOwner;
    const base = repo.base ?? data.defaultBranchRef?.name;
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
    return { name, base };
  }

  /** A listed issue as GitHub has it now, with who labelled it ready and who changed it since. */
  private async labelledIssue(
    info: RepoInfo,
    number: number,
    folder: string,
  ): Promise<LabelledIssue> {
    const [owner, name] = info.name.split("/");
    const answer = await this.gh(
      [
        "api",
        "graphql",
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${number}`,
        "-f",
        `query=${LABELLED_ISSUE_QUERY}`,
      ],
      folder,
    );
    return readLabelledIssue(answer, number);
  }

  /** Why a ready issue mustn't be built: who labelled it, or who changed it since. */
  private async whyNot(now: LabelledIssue, folder: string): Promise<string | null> {
    const label = `\`${LABELS.ready.name}\` label`;
    const name = (login: string | null) =>
      login ? `\`${login}\`` : "someone autopilot couldn't identify";
    const labeler = now.labelled?.login ?? null;
    if (!(await this.mayLabel(labeler, folder))) {
      return `The ${label} was added by ${name(labeler)}, who isn't allowed to start autopilot builds.`;
    }
    for (const { login, what } of now.changes) {
      if (await this.mayEdit(login, folder)) continue;
      const did = what === "title" ? "changed" : "edited";
      return `The issue's ${what} was ${did} by ${name(login)} after the ${label} was added, and they aren't allowed to start autopilot builds.`;
    }
    if (!now.more) return null;
    return `The issue was changed too many times after the ${label} was added for autopilot to check who made each change.`;
  }

  private async mayLabel(login: string | null, folder: string): Promise<boolean> {
    const { labelers } = this.config;
    if (labelers.length) return isOneOf(login, labelers);
    return isOneOf(login, [await this.signedIn(folder)]);
  }

  /**
   * Whether a change to a labelled issue leaves it approved: made by someone who may label, or by
   * the account `gh` is signed in as, which makes autopilot's own edits.
   */
  private async mayEdit(login: string | null, folder: string): Promise<boolean> {
    return isOneOf(login, this.config.labelers) || isOneOf(login, [await this.signedIn(folder)]);
  }

  /** The account `gh` is signed in as. */
  private async signedIn(folder: string): Promise<string> {
    this.viewer ??= (await this.gh(["api", "user", "--jq", ".login"], folder)).trim();
    return this.viewer;
  }

  /**
   * A new record for the issue that keeps what the next build carries on from: the branch of
   * the last build that left one to carry on from, why that build stopped, who worked on it, and
   * the last verdict on it.
   */
  private fresh(info: RepoInfo, repo: AutopilotRepo, issue: Issue, now: number): Build {
    const build = this.blank(info, repo, issue, now);
    const earlier = this.saved.builds.find((entry) => entry.id === build.id && resumable(entry));
    if (earlier) {
      Object.assign(build, {
        branch: earlier.branch,
        prUrl: earlier.prUrl,
        reuse: earlier.reuse,
        // Judging it again needs no session, so it keeps the one that built it.
        sessionId: earlier.reuse === "judge" ? earlier.sessionId : null,
        handback: earlier.handback,
        models: [...earlier.models],
        builders: earlier.builders && [...earlier.builders],
        lastVerdict: earlier.lastVerdict,
      });
    }
    return build;
  }

  /** Turns down a ready issue that mustn't be built: its label goes, and a comment says why. */
  private async skip(info: RepoInfo, repo: AutopilotRepo, issue: Issue, reason: string) {
    // The branch an earlier build left is kept for the next allowed launch.
    const build: Build = {
      ...this.fresh(info, repo, issue, this.now()),
      state: "skipped",
      note: reason,
      // The label goes first, so the issue isn't turned down again on every check.
      pending: {
        label: "",
        comment: `Autopilot didn't start this issue. ${reason} Someone allowed to can read the issue as it is now and add the label again.`,
      },
    };
    this.saved.builds = [build, ...this.saved.builds.filter((entry) => entry.id !== build.id)];
    this.save();
    await this.deliver(build);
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
      reuse: null,
      note: "Starting",
      round: 0,
      models: [],
      builders: [],
      pending: null,
      handoffError: null,
      handback: null,
      cleanup: false,
      startedAt: now,
      updatedAt: now,
    };
  }

  /**
   * Starts on a ready issue: drafts its goal when it has none, which doesn't count toward the
   * daily cap, or builds toward it. A build after the goal came back to you carries on from the
   * last build's branch.
   */
  private launch(
    info: RepoInfo,
    repo: AutopilotRepo,
    issue: Issue,
    app: { forApp: boolean; size?: GoalSize } = { forApp: false },
  ): Promise<void> {
    const now = this.now();
    // The branch the last build left is carried on from, even across a new draft.
    const build = this.fresh(info, repo, issue, now);
    if (app.forApp) build.forApp = true;
    if (app.size) build.size = app.size;
    const goal = goalOf(issue.body);
    if (goal) this.saved.started.push(now);
    else Object.assign(build, { state: "drafting", note: "Drafting a goal from the issue" });
    this.saved.builds = [build, ...this.saved.builds.filter((entry) => entry.id !== build.id)];
    this.save();
    const work = goal
      ? this.build(build, info, repo, issue, goal)
      : this.draft(build, info, repo, issue);
    const pipeline = work.finally(() => {
      this.running.delete(build.id);
    });
    this.running.set(build.id, pipeline);
    return pipeline;
  }

  /**
   * Builds one issue now, for the app orchestrator: no poll and no labeller check, since the
   * caller filed the issue from your charter itself. Pause and your caps still apply. Resolves
   * with the build once it is over, or null when it can't start now: paused, at a cap, shutting
   * down, already building, or with an issue update GitHub hasn't taken yet.
   */
  async buildIssue(
    repo: AutopilotRepo,
    number: number,
    options: { size?: GoalSize } = {},
  ): Promise<Build | null> {
    // A build recovery is still handing back mustn't be confused with a new one.
    await this.recovering;
    if (!this.canLaunch()) return null;
    const info = await this.repoInfo(repo);
    const id = `${info.name}#${number}`;
    if (!this.mayStart(id)) return null;
    const now = await this.issueNow(info, number, repo.folder);
    const last = () => this.saved.builds.find((entry) => entry.id === id);
    if (!now.open) {
      // Its pull request merged and closed it, such as just before a restart: that's the result.
      const merged = last();
      if (merged?.state === "merged") return structuredClone(merged);
      throw new Error(`issue #${number} is closed`);
    }
    if (!this.canLaunch() || !this.mayStart(id)) return null;
    // Back as it was, still waiting for a judge, with no build started or counted.
    const held = await this.heldForJudge(id, info, repo, now.issue);
    if (held) return structuredClone(held);
    if (!this.canLaunch() || !this.mayStart(id)) return null;
    await this.launch(info, repo, now.issue, { forApp: true, size: options.size });
    const build = last();
    // Shutting down mid-build leaves it in progress, for the next start to hand back.
    return build && !ACTIVE.includes(build.state) ? structuredClone(build) : null;
  }

  /**
   * Has a model draft the issue's goal, with no tools, adds it to the issue under a Goal heading,
   * and hands it to you to refine. Nothing is built until you label the issue ready again.
   */
  private async draft(build: Build, info: RepoInfo, repo: AutopilotRepo, issue: Issue) {
    try {
      const answer = await this.ask(
        draftGoalPrompt({ repo: info.name, issue, checks: repo.checks }),
        {
          accept: (text) => cleanDraft(text) || null,
          noAnswer: "no model gave a draft",
          effort: ASK_EFFORT.youReview,
          tag: buildTag(build, "goal draft"),
        },
      );
      this.live();
      const ready = `then add the \`${LABELS.ready.name}\` label again to start the build`;
      if ("why" in answer) {
        const why = `Autopilot couldn't draft a goal for this issue: ${answer.why}.`;
        return await this.handBack(build, {
          note: why,
          comment: `${why} Add a \`## Goal\` section to the issue saying what done means, ${ready}.`,
        });
      }
      // You may have edited the issue while the models worked: the draft goes into it as it is now.
      const { issue: now } = await this.issueNow(info, issue.number, repo.folder);
      this.live();
      if (goalOf(now.body)) {
        this.update(build, {
          state: "skipped",
          note: "The issue got a goal while autopilot drafted one, so the draft was dropped. Autopilot builds toward the issue's goal while it is labelled ready.",
        });
        return;
      }
      const body = replaceGoal(now.body, answer.result);
      await this.gh(
        ["issue", "edit", String(issue.number), "--repo", info.name, "--body-file", "-"],
        repo.folder,
        body,
      );
      this.live();
      await this.handBack(build, {
        note: `${answer.label} drafted a goal at the end of the issue. Refine it there, then label the issue ready.`,
        comment: [
          `Autopilot drafted a goal for this issue with ${answer.label} and added it at the end, under **Goal**. Refine it there: a build works until a model that didn't build it confirms every point of it, so make each point something it can check from the diff and the check results.`,
          "",
          `Settle or delete any open questions, ${ready}.`,
        ].join("\n"),
      });
    } catch (error) {
      if (this.stopping) return;
      await this.draftCutShort(
        build,
        `Autopilot hit an error while drafting a goal: ${message(error)}.`,
      );
    }
  }

  /**
   * Hands back an issue whose draft was cut short. The draft may already be in the issue, so it
   * goes to refine-goal, never straight to a build you could start without reading it.
   */
  private draftCutShort(build: Build, why: string): Promise<void> {
    return this.handBack(build, {
      note: why,
      comment: `${why} The issue's Goal section may hold a draft you haven't seen. Check what it says, then add the \`${LABELS.ready.name}\` label again to start the build.`,
    });
  }

  private async build(
    build: Build,
    info: RepoInfo,
    repo: AutopilotRepo,
    issue: Issue,
    goal: string,
  ) {
    const { folder } = repo;
    let worktree: string | null = null;
    // Why the last build on the branch handed the goal back, told to this one if it carries on.
    const resumed = build.handback ?? "";
    build.handback = null;
    try {
      await this.relabel(info.name, folder, issue.number, LABELS.building.name);
      await this.git(["fetch", "origin", "--prune"], folder);
      // Forgets worktrees whose folders were deleted by hand.
      await this.git(["worktree", "prune"], folder);
      const pr = build.prUrl ? await this.openPr(info, build.prUrl, folder) : null;
      // One you closed was turned down, so its branch isn't carried on from.
      const given = !build.prUrl || pr !== null ? build.branch : "";
      const earlier = given && (await this.refExists(folder, `refs/heads/${given}`)) ? given : null;
      const carryOn = earlier !== null;
      // Starting over from the base, nothing an earlier build did is in this one.
      if (!carryOn) {
        Object.assign(build, {
          models: [],
          builders: [],
          lastVerdict: null,
          prUrl: null,
          reuse: null,
          sessionId: null,
        });
      }
      const judgeFirst = build.reuse === "judge";
      const target = this.freeWorktree(info, issue.number);
      let branch: string;
      let add: string[];
      if (earlier && !(await this.checkedOut(folder, earlier))) {
        branch = earlier;
        add = ["worktree", "add", target, earlier];
      } else {
        // A branch checked out elsewhere, such as where you looked at it, can't be built in
        // again, so its work carries on in a new branch made from it.
        branch = await this.freeBranch(
          folder,
          `switchboard/${issue.number}-${slugify(issue.title)}`,
        );
        // The earlier pull request is of the other branch.
        Object.assign(build, { prUrl: null, reuse: null });
        add = ["worktree", "add", "-b", branch, target, earlier ?? `origin/${info.base}`];
      }
      mkdirSync(this.deps.worktrees, { recursive: true });
      // Saved first, so a shutdown while git makes them still leaves them for the next start.
      this.update(build, { branch, worktree: target, cleanup: true });
      await this.git(add, folder);
      worktree = target;
      this.live();
      // Carried-on work is brought up to date, so it is checked and judged against the base as
      // it is now, acceptance tests included.
      // Commits you added to its pull request come first: without them the push is rejected.
      const conflicts = earlier ? await this.takeIn(worktree, earlier, info.base) : [];
      const run: Run = {
        worktree,
        conflicts,
        judgeFirst: judgeFirst && !conflicts.length,
        description: pr?.description ?? "",
        session: null,
        effort: null,
        round: 0,
        met: null,
        copilot: null,
        ask: null,
        published: null,
      };
      const why = carryOn ? resumed : null;
      let outcome = await this.work(build, info, repo, issue, goal, why, run);
      for (let catchUps = 0; ;) {
        const current = outcome;
        const landed = await this.inTurn(info.name, () =>
          this.finish(
            build,
            info,
            repo,
            issue,
            goal,
            target,
            current,
            catchUps < MAX_CATCH_UPS,
            run,
          ),
        );
        if (landed === "review") {
          // Waited for out of turn, so other pull requests in the repo can land meanwhile.
          const { comments, note } = await this.copilotComments(
            info,
            build.prUrl ?? "",
            target,
            current.sha ?? "",
          );
          run.copilot = note;
          // You may have merged or closed it meanwhile, which settles it.
          if (await this.settledWhileWaiting(build, target)) break;
          // With nothing to fix, what was checked and judged goes on to merge.
          if (!comments.length) continue;
          run.ask = copilotFixPrompt(comments);
          // You may have added commits while it waited, which the fix is then checked with.
          await this.git(["fetch", "origin", "--prune"], worktree);
          run.conflicts = await this.takeIn(worktree, build.branch, info.base);
        } else if (landed === "behind" || landed === "ahead") {
          catchUps += 1;
          const met = current.review?.verdict === "met";
          this.update(build, {
            state: "building",
            // With a pull request open and the goal met, that is what's brought up to date.
            ...(build.prUrl && met && { reuse: "judge" as const }),
            note:
              landed === "behind"
                ? `Other work merged into ${info.base}. Taking it in`
                : `Commits were added to ${build.branch} on GitHub. Taking them in`,
          });
          run.conflicts = await this.takeIn(worktree, build.branch, info.base);
          run.judgeFirst = !run.conflicts.length;
          // What it takes in is always published again, as its checks and verdict may differ.
          run.published = null;
        } else break;
        outcome = await this.work(build, info, repo, issue, goal, why, run);
      }
    } catch (error) {
      // Shutting down: the build stays in progress, and the next start hands it back.
      if (this.stopping) return;
      const unsaved =
        worktree && existsSync(worktree)
          ? await this.saveWork(worktree, "Save the work in progress")
          : null;
      const why = unsaved ? ` Its unfinished changes couldn't be committed: ${unsaved}` : "";
      await this.giveUp(
        build,
        `Autopilot hit an error: ${message(error)}.${why}`,
        "Autopilot hit an error",
      );
    } finally {
      // The folder as saved, not as made: git may have failed partway through making it.
      if (!this.stopping) await this.close(build, build.worktree || null);
    }
  }

  /**
   * Opens and merges a repo's pull requests one at a time, so that what each was checked against
   * is still the base as it merges.
   */
  private inTurn<T>(repo: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.landing.get(repo) ?? Promise.resolve()).then(work);
    this.landing.set(
      repo,
      mine.catch(() => {}),
    );
    return mine;
  }

  /** An open pull request's description from the agent, or null when it isn't open. */
  private async openPr(
    info: RepoInfo,
    prUrl: string,
    cwd: string,
  ): Promise<{ description: string } | null> {
    const data = JSON.parse(
      await this.gh(
        ["pr", "view", prNumber(prUrl), "--repo", info.name, "--json", "state,body"],
        cwd,
      ),
    ) as { state?: string; body?: string };
    if (data.state?.toUpperCase() !== "OPEN") return null;
    return { description: agentPart(data.body ?? "") };
  }

  /** The address of the repo's open pull request from a branch into the base, or null. */
  private async findPr(info: RepoInfo, branch: string, cwd: string): Promise<string | null> {
    const listed = await this.gh(
      [
        "pr",
        "list",
        "--repo",
        info.name,
        "--head",
        branch,
        "--base",
        info.base,
        "--state",
        "open",
        "--json",
        "url,isCrossRepository",
      ],
      cwd,
    );
    const open = JSON.parse(listed) as { url: string; isCrossRepository: boolean }[];
    // A fork's branch can have the same name.
    return open.find((pr) => !pr.isCrossRepository)?.url ?? null;
  }

  /** The session a build's agent works in, held so nothing else edits its worktree. */
  private openSession(
    build: Build,
    issue: Issue,
    worktree: string,
    checks: string[],
  ): { sessionId: string; key: string } {
    const session = this.deps.sessions.create(worktree, {
      group: build.folder,
      title: `#${issue.number} ${issue.title}`,
    });
    const key = this.deps.sessions.hold(
      session.id,
      `Autopilot is building issue #${issue.number} here. You can stop the agent while it works; sending is off until the build is over.`,
      checks,
    );
    this.update(build, { sessionId: session.id });
    return { sessionId: session.id, key };
  }

  /** The backends of models known only by their labels, or null unless every one is known. */
  private buildersOf(labels: string[]): string[] | null {
    const known = [...backendModels(this.deps.engine)];
    const builders: string[] = [];
    for (const label of labels) {
      // The label as saved comes first, since your own config may still use an old one.
      const named = (wanted: string) => known.find(([, entry]) => entry.label === wanted);
      const backend = named(label) ?? named(currentLabel(label));
      if (!backend) return null;
      if (!builders.includes(backend[0])) builders.push(backend[0]);
    }
    return builders.length ? builders : null;
  }

  /**
   * Removes the build's worktree unless it holds changes that aren't on the branch, and makes its
   * session read-only for good, since a later attempt may build in a folder like it.
   */
  private async close(build: Build, worktree: string | null): Promise<void> {
    const there = worktree && existsSync(worktree) ? worktree : null;
    const removed = there ? await this.removeWorktree(build.folder, there) : "removed";
    // Shutting down partway: the build still owes its cleanup, and the next start finishes it.
    if (removed === "stopped" || this.stopping) return;
    let kept = "";
    if (removed === "kept") {
      kept = ` Its worktree is kept at ${there}, since git wouldn't remove it: it may have changes that aren't on the branch.`;
      this.update(build, { note: `${build.note}${kept}` });
    }
    if (build.sessionId) {
      const where = build.branch ? ` Its work is on the branch ${build.branch}.` : "";
      this.deps.sessions.seal(
        build.sessionId,
        `Autopilot's build of issue #${build.issue} is over, so this session is read-only.${where}${kept}`,
      );
    }
    this.update(build, { cleanup: false });
  }

  /**
   * The effort an agent's turn runs at, and why. The first turn of a goal the planner sized runs at
   * the effort for its size; without a size, the router matches it to the goal. A fix round after
   * failed checks or an unmet goal runs a level above the turn before, up to xhigh; other turns,
   * such as Copilot's comments or catching up, keep the level the turn before ran at.
   */
  private turnEffort(
    build: Build,
    run: Run,
    turn: Turn,
  ): Pick<RunHints, "effort" | "effortReason"> {
    const last = run.effort;
    if (last && turn.kind === "keep") {
      return { effort: last.effort, effortReason: "kept from the turn before" };
    }
    if (last && turn.kind === "raise") {
      const backend = this.deps.engine.status().backends.find((entry) => entry.id === last.backend);
      const effort = raiseEffort(backend?.efforts ?? [], last.effort);
      return {
        effort,
        effortReason:
          effort === last.effort
            ? `kept at the highest level for a fix round, after ${turn.after}`
            : `raised a level after ${turn.after}`,
      };
    }
    if (build.size) {
      return { effort: sizeEffort(build.size), effortReason: `goal sized ${build.size}` };
    }
    return { effort: "auto", effortReason: "matched to the goal's size" };
  }

  /**
   * The agent's rounds of work toward the goal. After each, the dashboard commits what the agent
   * left, runs the checks on that commit and, once they pass without changing any file, has a
   * model that didn't build it judge it against the goal. What fails or is unmet goes back to the
   * agent until the rounds run out. With `judgeFirst`, it starts with no agent: the branch's work
   * was finished by an earlier build and only lacks a verdict, or took in other work on the base.
   */
  private async work(
    build: Build,
    info: RepoInfo,
    repo: AutopilotRepo,
    issue: Issue,
    goal: string,
    resumed: string | null,
    run: Run,
  ): Promise<Outcome> {
    const { worktree, conflicts, judgeFirst } = run;
    const { fixRounds } = this.config;
    // Saved as each model starts, so a shutdown or crash partway never loses who worked on it.
    const joined = (id: string) => {
      const backend = backendModels(this.deps.engine).get(id);
      const add = (list: string[], entry: string) =>
        list.includes(entry) ? list : [...list, entry];
      this.update(build, {
        models: add(build.models, backend?.label ?? id),
        builders: build.builders && add(build.builders, id),
      });
    };
    /** The instructions framing the last full build prompt, which the router doesn't size. */
    let frame = "";
    const start = (why: string | null) => {
      const parts = buildParts({
        repo: info.name,
        issue,
        goal,
        branch: build.branch,
        base: info.base,
        checks: repo.checks,
        locked: repo.locked,
        resumed: why,
        conflicts,
      });
      frame = parts.frame;
      return `${parts.frame}\n\n${parts.request}`;
    };
    // Copilot's comments, when it left some, come before anything else.
    let asked = run.ask;
    run.ask = null;
    /** What the agent is asked next; null when there is nothing to ask before judging. */
    let prompt =
      asked ??
      (judgeFirst ? null : run.session ? catchUpPrompt(info.base, conflicts) : start(resumed));
    // An agent new to the work is told of these with the rest of it.
    if (asked && run.session && conflicts.length) {
      prompt = `${catchUpPrompt(info.base, conflicts)}\n\n${asked}`;
    }
    /** What the first turn is, in the ledger. Each turn after it is a fix round. */
    const first = asked ? "Copilot fix" : run.session ? "catch-up" : "build";
    const firstRound = run.round;
    /** What the next turn is, which sets its effort: Copilot's comments and catching up keep it. */
    let turn: Turn = asked || run.session ? { kind: "keep" } : { kind: "first" };
    for (let { round } = run; ; round += 1) {
      run.round = round;
      let agent: AgentRun | null = null;
      if (prompt !== null) {
        const note = asked
          ? "The agent is working through Copilot's comments"
          : round
            ? `Fix round ${round} of ${fixRounds}`
            : "The agent is working";
        this.update(build, {
          state: asked || round ? "fixing" : "building",
          round,
          note,
          // From here its work differs from what was waiting for a verdict.
          reuse: build.prUrl ? "build" : null,
        });
        this.live();
        // An agent new to the work is told all of it, not only what to fix.
        if (!run.session && (round || asked)) prompt = start(prompt);
        asked = null;
        run.session ??= this.openSession(build, issue, worktree, repo.checks);
        const { sessionId, key } = run.session;
        const stage = round === firstRound ? first : `fix round ${round}`;
        const hints: RunHints = {
          ...this.turnEffort(build, run, turn),
          ...(frame && prompt.includes(frame) && { frame: { name: BUILD_FRAME, text: frame } }),
        };
        agent = await runAgentTurn(
          this.deps.sessions,
          sessionId,
          key,
          prompt,
          joined,
          hints,
          buildTag(build, stage),
        );
        if (agent.ran) {
          const { backend, effort } = agent.ran;
          run.effort = effort ? { backend, effort } : null;
        }
      }
      this.live();
      const outcome = (fields: Partial<Outcome>): Outcome => ({
        stopped: false,
        failure: null,
        refine: null,
        lockedTest: null,
        description: run.description,
        checks: [],
        review: null,
        rounds: round,
        sha: null,
        ...fields,
      });
      if (agent) {
        if (agent.stopped) return outcome({ stopped: true, failure: "The build was stopped" });
        // Earlier checks don't describe the agent's latest work, so none are reported.
        if (agent.error) return outcome({ failure: `The agent's run failed: ${agent.error}` });
        const reply = this.deps.clean?.(agent.reply) ?? agent.reply;
        const lockedTest = lockedTestReport(reply, repo.locked ?? []);
        if (lockedTest) {
          return outcome({
            refine: `The agent says a locked test is wrong: ${brief(lockedTest)}`,
            lockedTest,
          });
        }
        const question = goalQuestion(reply);
        if (question) {
          return outcome({
            refine: `The agent says the goal can't be met as written: ${brief(question)}`,
          });
        }
        run.description = reply.trim() || run.description;
      }
      await this.commitLeftovers(worktree, "Commit changes the agent left uncommitted");
      const sha = (await this.git(["rev-parse", "HEAD"], worktree)).trim();
      const after = `after ${round} of ${fixRounds} fix rounds`;

      // Against the base's tip, not where the branch left it, so restoring a path from the base
      // always clears it, and a branch behind the base can't keep old acceptance tests.
      const touched = lockedChanges(
        await this.git(["diff", "-z", "--name-status", `origin/${info.base}`, sha], worktree),
        repo.locked ?? [],
      );
      if (touched.length) {
        if (round < fixRounds) {
          prompt = fixLockedPrompt(touched, info.base);
          // Putting files back is no harder than the work was.
          turn = { kind: "keep" };
          continue;
        }
        return outcome({
          sha,
          refine: `The build still changes locked paths ${after}: ${touched.join(", ")}.`,
        });
      }

      this.update(build, { state: "checking", note: "Running the checks" });
      const checks = await this.runChecks(repo.checks, worktree, sha);
      this.live();
      const failed = checks.find((check) => check.status === "failed");
      // A check that rewrites or adds files would leave the PR different from what was checked.
      const changed = failed
        ? ""
        : await this.git(["status", "--porcelain", "--untracked-files=normal"], worktree);
      if (failed || changed.trim()) {
        if (round < fixRounds) {
          prompt = failed ? fixChecksPrompt(failed) : fixChangedFilesPrompt(changed);
          turn = { kind: "raise", after: failed ? "failed checks" : "the checks changed files" };
          continue;
        }
        return outcome({
          checks,
          sha,
          refine: failed
            ? `\`${failed.command}\` still fails ${after}.`
            : `The checks still change files ${after}: ${changedFiles(changed).join(", ")}.`,
        });
      }

      this.update(build, {
        state: "reviewing",
        note: "A model that didn't build it is checking the goal",
      });
      const review = await this.review(build, info, issue, goal, repo.checks, run, sha);
      this.live();
      if (review.verdict === "unmet" && round < fixRounds) {
        prompt = fixGoalPrompt(review);
        turn = { kind: "raise", after: "the goal was judged unmet" };
        continue;
      }
      const fields = { checks, review, sha };
      if (review.verdict === "met") return outcome(fields);
      if (review.verdict === "none") {
        return outcome({ ...fields, failure: `The goal wasn't checked: ${review.findings}` });
      }
      return outcome({
        ...fields,
        refine:
          review.verdict === "impossible"
            ? `${review.reviewer} judged that the goal can't be met as written.`
            : `${review.reviewer} still finds the goal unmet ${after}.`,
      });
    }
  }

  /**
   * Pushes the commit that was checked and judged, never anything added after, and opens the pull
   * request; or hands the goal back to you to refine, or the issue when there is nothing to open.
   * With `mayCatchUp`, returns "behind" when the pull request can't merge yet because the base has
   * moved on from what was checked, and "ahead" when the branch on GitHub has commits that what
   * was checked lacks, so it can't be pushed. Returns "review" when Copilot has been asked to
   * review it before it merges, which the caller waits for.
   */
  private async finish(
    build: Build,
    info: RepoInfo,
    repo: AutopilotRepo,
    issue: Issue,
    goal: string,
    worktree: string,
    outcome: Outcome,
    mayCatchUp: boolean,
    run: Run,
  ): Promise<void | "behind" | "ahead" | "review"> {
    if (outcome.refine) {
      const unsaved = await this.saveWork(
        worktree,
        "Save the work in progress when the goal went back to you",
      );
      const kept = unsaved
        ? ` Its last changes couldn't be committed: ${unsaved}`
        : ` Its work so far is on the local branch \`${build.branch}\`, and the next build carries on from it.`;
      const { review } = outcome;
      const failed = outcome.checks.find((check) => check.status === "failed");
      const details = [
        review?.reviewer && review.findings
          ? `${review.reviewer}'s findings:\n\n${head(review.findings, 10_000)}`
          : "",
        failed
          ? `The end of \`${failed.command}\`'s output:\n\n${fenced(tail(failed.output, MAX_OUTPUT_IN_PR) || "(no output)")}`
          : "",
      ];
      // What the next build is told: the reason, with a trimmed copy of the findings or output.
      const handback = [
        outcome.refine,
        review?.reviewer && review.findings
          ? `${review.reviewer}'s findings:\n${head(review.findings, 2_000)}`
          : "",
        failed ? `The end of \`${failed.command}\`'s output:\n${tail(failed.output, 1_500)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      return this.handBack(build, {
        note: `${outcome.refine}${kept}`,
        handback,
        lockedTest: outcome.lockedTest,
        comment: [
          `The goal is back with you. ${outcome.refine}`,
          ...details.filter(Boolean),
          `${kept.trim()} Refine the **Goal** section of this issue: narrow it, settle what's unclear, or split it into smaller issues, or leave it as it is to give the build another try. Then add the \`${LABELS.ready.name}\` label again.`,
        ].join("\n\n"),
      });
    }
    if (outcome.stopped) {
      const unsaved = await this.saveWork(
        worktree,
        "Save the work in progress when the build stopped",
      );
      const saved = unsaved
        ? ` Its last changes couldn't be committed: ${unsaved}`
        : ` Its work so far is on the local branch \`${build.branch}\`.`;
      this.update(build, { stopped: true });
      return this.giveUp(build, `The build was stopped.${saved}`, "The build was stopped");
    }
    let sha = outcome.sha;
    if (!sha) {
      // The agent failed before its latest work was checked: the draft shows that work as it is.
      await this.commitLeftovers(worktree, "Commit changes the agent left uncommitted");
      sha = (await this.git(["rev-parse", "HEAD"], worktree)).trim();
    }
    const commits = Number(
      (await this.git(["rev-list", "--count", `origin/${info.base}..${sha}`], worktree)).trim(),
    );
    if (!commits) {
      const why = outcome.failure ? `${outcome.failure}, and the` : "The";
      return this.giveUp(
        build,
        `${why} agent made no commits, so there is no pull request.`,
        "The agent made no commits, so there is no pull request",
      );
    }
    const draft = outcome.failure !== null;
    const earlierPr = build.prUrl;
    // Commits added to its branch on GitHub meanwhile go in first: a push without them is rejected.
    await this.git(["fetch", "origin", "--prune"], worktree);
    if (await this.lacksPushed(worktree, build.branch, sha)) {
      if (outcome.sha) {
        if (mayCatchUp) return "ahead";
        const met = outcome.review?.verdict === "met";
        if (earlierPr && met) this.update(build, { reuse: "judge" });
        return this.giveUp(
          build,
          `Commits kept being added to ${build.branch} on GitHub while this built, so its work wasn't pushed: it was never checked with them. It is on the local branch \`${build.branch}\`.`,
          "Commits kept being added to its branch while it built, so its work wasn't pushed",
        );
      }
      // Nothing was checked, so there is nothing to check again: the draft shows both as they are.
      if ((await this.takeIn(worktree, build.branch)).length) {
        return this.giveUp(
          build,
          `${outcome.failure}. Its work wasn't pushed, since merging the commits added to ${build.branch} on GitHub conflicts. It is on the local branch \`${build.branch}\`.`,
          "The agent's run failed, and its work conflicts with commits added to its branch",
        );
      }
      sha = (await this.git(["rev-parse", "HEAD"], worktree)).trim();
    }
    let prUrl: string;
    if (earlierPr && !draft && run.published === sha) {
      // Published as it is before it waited for Copilot: pushing and describing it again would
      // only undo edits made to the pull request meanwhile.
      prUrl = earlierPr;
    } else {
      const testChanges = testFileChanges(
        await this.git(["diff", "-z", "--name-status", `origin/${info.base}...${sha}`], worktree),
      );
      this.update(build, {
        state: "opening",
        note: earlierPr ? "Updating the pull request" : "Opening the pull request",
      });
      await this.git(["push", "origin", `${sha}:refs/heads/${build.branch}`], worktree);
      // An earlier build may have opened one without hearing back from GitHub.
      const openPr = earlierPr ?? (await this.findPr(info, build.branch, worktree));
      // Carried on from like one it knew of all along.
      if (openPr && !earlierPr) this.update(build, { prUrl: openPr, reuse: "build" });
      const body = prBody({
        issue: issue.number,
        // Links into this worktree would point at this machine; they point at the pushed commit.
        description: repoLinks(outcome.description, worktree, info.name, sha),
        goal,
        checks: outcome.checks,
        review: outcome.review,
        testChanges,
        models: build.models,
        rounds: outcome.rounds,
        fixRounds: this.config.fixRounds,
        failure: outcome.failure,
      });
      if (openPr) {
        const number = prNumber(openPr);
        await this.gh(
          // Into the base as it is now: an earlier build's may have been into another.
          ["pr", "edit", number, "--repo", info.name, "--base", info.base, "--body-file", "-"],
          worktree,
          body,
        );
        const undo = draft ? ["--undo"] : [];
        await this.gh(["pr", "ready", number, "--repo", info.name, ...undo], worktree);
      }
      const create = () =>
        this.gh(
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
      const created =
        openPr ??
        (await create().catch(async (error: unknown) => {
          if (this.stopping) throw error;
          // The call can fail after GitHub made it, such as when its reply is lost.
          const made = await this.findPr(info, build.branch, worktree).catch(() => null);
          if (!made) throw error;
          return made;
        }));
      prUrl = created.match(/https:\/\/\S+/)?.[0] ?? created.trim();
      const { reuse } = build;
      // Saved at once, so a restart before the outcome is saved carries on with it.
      this.update(build, { prUrl, reuse: reuse ?? (draft ? "build" : "judge") });
      // Anything the checks left behind stays on the local branch, not in the pull request.
      await this.saveWork(
        worktree,
        "Keep files left after the last checks (not in the pull request)",
      );
      this.update(build, { reuse });
      run.published = sha;
    }
    if (draft) {
      const unjudged = outcome.review?.askAgain === true;
      // With no model to judge it, the next build waits for one rather than stopping the same way.
      const noJudge = outcome.review?.blocked ? outcome.review.findings : null;
      this.update(build, { prUrl, noJudge, ...(unjudged ? { reuse: "judge" as const } : {}) });
      return this.giveUp(
        build,
        `${outcome.failure}. The draft pull request ${prUrl} has the details.`,
        "Its pull request isn't ready, so it was opened as a draft",
      );
    }
    const merges = await this.merges(repo, info);
    if (merges !== "yes") {
      const unsure =
        merges === "unknown"
          ? `. It wasn't merged, since autopilot couldn't tell whether ${info.name} is Model Switchboard's own repo.`
          : "";
      this.update(build, {
        state: "pr-open",
        prUrl,
        note: `Checks pass and the goal is met${unsure}`,
        pending: { label: LABELS.prOpen.name, comment: null },
      });
      await this.deliver(build);
      return;
    }
    if (run.copilot === null) {
      this.update(build, { prUrl, note: "Asking Copilot to review the pull request" });
      const skipped = await this.askCopilot(info, prUrl, sha, worktree);
      if (skipped === null) {
        this.update(build, {
          state: "reviewing",
          note: "Waiting for Copilot's review of the pull request",
          // A restart while it waits hands it back, and the next build carries on with this PR.
          reuse: "judge",
        });
        return "review";
      }
      run.copilot = skipped;
    }
    this.update(build, { prUrl, note: "Merging the pull request" });
    // Only what was checked and judged against the base as it is now may merge.
    await this.git(["fetch", "origin", "--prune"], worktree);
    if (!(await this.contains(worktree, sha, `origin/${info.base}`))) {
      if (mayCatchUp) return "behind";
      this.update(build, { reuse: "judge" });
      return this.giveUp(
        build,
        `${info.base} kept moving on while this built, so ${prUrl} wasn't merged: it was never checked against the new ${info.base}.`,
        "The base branch moved on while it built, so its pull request wasn't merged",
      );
    }
    let refused: string | null = null;
    try {
      await this.gh(
        [
          "pr",
          "merge",
          prNumber(prUrl),
          "--repo",
          info.name,
          "--squash",
          "--match-head-commit",
          sha,
        ],
        worktree,
      );
    } catch (error) {
      refused = message(error);
    }
    // A merge call can fail after GitHub merged, such as when its reply is lost. And a repo with a
    // merge queue, or one that merges when its own checks pass, takes the merge without doing it
    // yet. So only GitHub saying it's merged counts, whatever came of the call.
    const { state, error: unread } = await this.stateAfterMerge(info, prUrl, worktree);
    if (state === null) {
      const asked = refused === null ? "" : ` The merge call failed: ${refused}.`;
      return this.giveUp(
        build,
        `The goal is met, but autopilot couldn't tell whether ${prUrl} merged: ${unread}.${asked} Check the pull request before you start this again.`,
        "The goal is met, but autopilot couldn't tell whether its pull request merged",
      );
    }
    if (state !== "MERGED" && refused !== null) {
      return this.giveUp(
        build,
        `The goal is met and ${prUrl} is open, but autopilot couldn't merge it: ${refused}.`,
        "The goal is met, but autopilot couldn't merge its pull request",
      );
    }
    if (state !== "MERGED") {
      return this.giveUp(
        build,
        `The goal is met, but GitHub doesn't show ${prUrl} merged yet: it may be queued or set to merge on its own. It isn't counted as merged.`,
        "The goal is met, but its pull request isn't merged yet",
      );
    }
    // Merging into the default branch closes the issue, through the pull request's "Closes" line.
    // One that merged into another branch stays open until that branch does.
    this.update(build, {
      state: "merged",
      note: `Checks pass, the goal is met, and the pull request is merged${run.copilot ? `. ${run.copilot}` : ""}`,
      pending: { label: LABELS.prOpen.name, comment: null },
    });
    await this.deliver(build);
  }

  /**
   * Whether autopilot merges the repo's met goals: when it says so, and never in its own repo,
   * whether reached through the same folder, a link to it, or another clone of it. "unknown"
   * when its own repo on GitHub can't be read, since that doesn't make this one safe; the next
   * build reads it again.
   */
  private async merges(repo: AutopilotRepo, info: RepoInfo): Promise<"yes" | "no" | "unknown"> {
    if (!repo.autoMerge) return "no";
    const own = this.deps.ownFolder;
    if (!own) return "yes";
    if (sameFolder(repo.folder, own)) return "no";
    if (this.ownName === null) {
      const name = await this.gh(
        ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
        own,
      )
        .then((text) => text.trim())
        .catch((error: unknown) => this.unlessStopping(error, ""));
      if (!name) return "unknown";
      this.ownName = name;
    }
    return this.ownName.toLowerCase() === info.name.toLowerCase() ? "no" : "yes";
  }

  /**
   * Asks Copilot to review the pull request at commit `sha` before it merges, unless it already
   * has been, such as by a repo that asks on every pull request. Returns null once it's asked, or
   * why it wasn't: its credits are used up with extra spending off, GitHub refused the request,
   * or the repo's last pull request got no review in time.
   */
  private async askCopilot(
    info: RepoInfo,
    prUrl: string,
    sha: string,
    cwd: string,
  ): Promise<string | null> {
    const quietUntil = this.copilotQuiet.get(info.name.toLowerCase()) ?? 0;
    if (this.now() < quietUntil) {
      return "Copilot wasn't asked to review it, since it didn't review an earlier pull request here in time.";
    }
    const credits = await this.gh(["api", "copilot_internal/user"], cwd).then(
      copilotCredits,
      (error: unknown) => this.unlessStopping(error, null),
    );
    if (credits === "used-up") {
      return "Copilot wasn't asked to review it, since your Copilot credits are used up and extra spending is off.";
    }
    const number = prNumber(prUrl);
    if (await this.copilotAsked(info, number, sha, cwd)) return null;
    try {
      await this.gh(["pr", "edit", number, "--repo", info.name, "--add-reviewer", "@copilot"], cwd);
    } catch (error) {
      this.live();
      return `Copilot couldn't be asked to review it: ${brief(message(error), 200)}.`;
    }
    return null;
  }

  /**
   * Asks Copilot to review commit `sha` of a pull request that merges itself, such as an app's
   * setup, and waits for its review, as before a goal build's pull request merges: not when the
   * Copilot credits are used up with extra spending off or the repo is in its quiet spell, once
   * only, and for up to 15 minutes. Returns the comments it left on the code, none when it wasn't
   * asked or didn't review in time, and what came of it, in the words of a build's note.
   */
  async reviewByCopilot(
    pr: { repo: string; base: string; url: string; sha: string },
    cwd: string,
  ): Promise<{ comments: CopilotComment[]; note: string }> {
    const info: RepoInfo = { name: pr.repo, base: pr.base };
    const skipped = await this.askCopilot(info, pr.url, pr.sha, cwd);
    if (skipped !== null) return { comments: [], note: skipped };
    return this.copilotComments(info, pr.url, cwd, pr.sha);
  }

  /**
   * Whether Copilot has reviewed commit `sha` of the pull request, or is asked to review it.
   * GitHub doesn't always list Copilot among the requested reviewers while its review is
   * pending, so the pull request's timeline is read too.
   */
  private async copilotAsked(
    info: RepoInfo,
    number: string,
    sha: string,
    cwd: string,
  ): Promise<boolean> {
    try {
      if ((await this.copilotReview(info, number, sha, cwd)) !== null) return true;
      const requested = JSON.parse(
        await this.gh(["api", `repos/${info.name}/pulls/${number}/requested_reviewers`], cwd),
      ) as { users?: GitHubUser[] };
      if ((requested.users ?? []).some(isCopilotRequested)) return true;
      const pages = JSON.parse(
        await this.gh(
          [
            "api",
            "--paginate",
            "--slurp",
            `repos/${info.name}/issues/${number}/timeline?per_page=100`,
          ],
          cwd,
        ),
      ) as TimelineEvent[][];
      return copilotPending(pages.flat(), sha);
    } catch (error) {
      return this.unlessStopping(error, false);
    }
  }

  /**
   * The id of Copilot's latest review of commit `sha` of the pull request, or null. The look is
   * cut off at `until`, when given.
   */
  private async copilotReview(
    info: RepoInfo,
    number: string,
    sha: string,
    cwd: string,
    until?: number,
  ): Promise<number | null> {
    const pages = JSON.parse(
      await this.gh(
        ["api", "--paginate", "--slurp", `repos/${info.name}/pulls/${number}/reviews?per_page=100`],
        cwd,
        undefined,
        this.timeLeft(until),
      ),
    ) as { id?: number; user?: { login?: string; type?: string }; commit_id?: string }[][];
    const reviews = pages
      .flat()
      .filter(
        (review) =>
          review.user?.login === COPILOT_REVIEWER &&
          review.user.type === "Bot" &&
          review.commit_id === sha,
      );
    return reviews.at(-1)?.id ?? null;
  }

  /**
   * Waits up to 15 minutes for the review Copilot was asked for, then returns its comments on
   * the code, minus any replies. No review in time leaves the repo unasked for a while, since
   * Copilot may not review there at all. A failed look is tried again until the time is up, and
   * one still going then is cut off: that ends the wait, not the build.
   */
  private async copilotComments(
    info: RepoInfo,
    prUrl: string,
    cwd: string,
    sha: string,
  ): Promise<{ comments: CopilotComment[]; note: string }> {
    const number = prNumber(prUrl);
    const deadline = this.now() + COPILOT_WAIT_MS;
    const until = deadline + COPILOT_OVERRUN_MS;
    let reviewed = false;
    const look = async () => {
      const review = await this.copilotReview(info, number, sha, cwd, until);
      if (review === null) return null;
      reviewed = true;
      return this.copilotReviewComments(info, number, review, cwd, until);
    };
    for (;;) {
      const comments = await look().catch((error: unknown) => this.unlessStopping(error, null));
      if (comments !== null) {
        const count = comments.length === 1 ? "a comment" : `${comments.length} comments`;
        const note = comments.length
          ? `Copilot left ${count} on it, which the agent worked through.`
          : "Copilot reviewed it and left no comments.";
        return { comments, note };
      }
      if (this.now() >= deadline) {
        if (reviewed) {
          const note = "Copilot reviewed it, but its comments couldn't be read within 15 minutes.";
          return { comments: [], note };
        }
        this.copilotQuiet.set(info.name.toLowerCase(), this.now() + COPILOT_QUIET_MS);
        return { comments: [], note: "Copilot didn't review it within 15 minutes." };
      }
      await this.sleep(Math.min(COPILOT_POLL_MS, deadline - this.now()));
    }
  }

  /**
   * Ends a build whose pull request was merged or closed on GitHub while it waited for Copilot,
   * as `followPrs` would have, and says whether it did. A failed lookup leaves it to go on.
   */
  private async settledWhileWaiting(build: Build, cwd: string): Promise<boolean> {
    const state = await this.prState(build.prUrl ?? "", cwd).catch((error: unknown) =>
      this.unlessStopping(error, "OPEN"),
    );
    if (state === "MERGED") {
      this.update(build, {
        state: "merged",
        note: "The pull request was merged on GitHub while it waited for Copilot's review",
        pending: { label: LABELS.prOpen.name, comment: null },
      });
    } else if (state === "CLOSED") {
      // The next build of the issue starts over rather than going on with a closed pull request.
      this.update(build, {
        state: "skipped",
        reuse: null,
        note: "The pull request was closed on GitHub without merging while it waited for Copilot's review",
        pending: { label: "", comment: null },
      });
    } else return false;
    await this.deliver(build);
    return true;
  }

  /** The comments on the code in Copilot's review, minus any replies, read before `until`. */
  private async copilotReviewComments(
    info: RepoInfo,
    number: string,
    review: number,
    cwd: string,
    until: number,
  ): Promise<CopilotComment[]> {
    const pages = JSON.parse(
      await this.gh(
        [
          "api",
          "--paginate",
          "--slurp",
          `repos/${info.name}/pulls/${number}/reviews/${review}/comments?per_page=100`,
        ],
        cwd,
        undefined,
        this.timeLeft(until),
      ),
    ) as { path?: string; line?: number | null; body?: string; in_reply_to_id?: unknown }[][];
    return pages
      .flat()
      .filter((comment) => !comment.in_reply_to_id && comment.body?.trim())
      .map((comment) => ({
        path: comment.path ?? "",
        line: typeof comment.line === "number" ? comment.line : null,
        body: comment.body ?? "",
      }));
  }

  /** `fallback`, unless the dashboard is shutting down, which ends the build instead. */
  private unlessStopping<T>(error: unknown, fallback: T): T {
    if (this.stopping) throw error;
    return fallback;
  }

  /**
   * A pull request's state once GitHub was asked to merge it, looked up a few times while it
   * isn't merged or the lookup fails. `state` is the last one GitHub gave, or null when every
   * lookup failed, with the last `error`.
   */
  private async stateAfterMerge(
    info: RepoInfo,
    prUrl: string,
    cwd: string,
  ): Promise<{ state: string | null; error: string }> {
    let state: string | null = null;
    let error = "";
    for (const wait of [0, ...MERGE_LOOK_WAITS_MS]) {
      if (wait) await this.sleep(wait);
      try {
        state = await this.prState(prNumber(prUrl), cwd, ["--repo", info.name]);
      } catch (failure) {
        this.live();
        error = message(failure);
      }
      if (state === "MERGED" || state === "CLOSED") break;
    }
    return { state, error };
  }

  /**
   * A pull request's state on GitHub, by its URL, or its number with `repo` flags: "OPEN",
   * "MERGED" or "CLOSED".
   */
  private async prState(pr: string, cwd: string, repo: string[] = []): Promise<string> {
    const data = JSON.parse(await this.gh(["pr", "view", pr, ...repo, "--json", "state"], cwd)) as {
      state?: string;
    };
    return data.state?.toUpperCase() ?? "";
  }

  /** Whether `commit` has `ancestor` in its history. */
  private async contains(worktree: string, commit: string, ancestor: string): Promise<boolean> {
    try {
      await this.git(["merge-base", "--is-ancestor", ancestor, commit], worktree);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether the branch on GitHub, as last fetched, has commits that `commit` lacks. */
  private async lacksPushed(worktree: string, branch: string, commit: string): Promise<boolean> {
    const pushed = `refs/remotes/origin/${branch}`;
    return (
      (await this.refExists(worktree, pushed)) && !(await this.contains(worktree, commit, pushed))
    );
  }

  /**
   * Merges in the build's own branch as last fetched from GitHub, when it's there, and then the
   * base, when given. Returns the ones that conflict: each of those merges is undone, and the
   * agent is asked to do it.
   */
  private async takeIn(worktree: string, own: string, base?: string): Promise<string[]> {
    const conflicts: string[] = [];
    const pushed = await this.refExists(worktree, `refs/remotes/origin/${own}`);
    for (const branch of [...(pushed ? [own] : []), ...(base ? [base] : [])]) {
      try {
        // --ff, so a merge.ff setting of yours can't refuse a merge that has no conflicts.
        await this.git(["merge", "--ff", "--no-edit", `origin/${branch}`], worktree);
      } catch {
        await this.git(["merge", "--abort"], worktree).catch(() => "");
        conflicts.push(branch);
      }
    }
    return conflicts;
  }

  /**
   * Moves the issue to needs-you and says why on it, retrying later if GitHub is down, and
   * alerts you with `summary`, which never quotes agent or tool output.
   */
  private async giveUp(build: Build, reason: string, summary: string): Promise<void> {
    const again = readyAgain(build);
    this.update(build, {
      state: "needs-you",
      note: reason,
      handback: reason,
      pending: {
        label: LABELS.needsYou.name,
        comment: `Autopilot needs you: ${reason}\n\nAdd the \`${LABELS.ready.name}\` label again ${again}.`,
      },
    });
    this.alert(build, summary);
    await this.deliver(build);
    this.advise(build);
  }

  /**
   * Alerts you that an issue is back with you. A build of an app's goal is left alone: the app
   * tries it again or asks you about it, and alerts you when it does.
   */
  private alert(build: Build, summary: string): void {
    if (build.forApp) return;
    const { key, alert } = needsYouAlert(build, summary);
    // The alert doesn't wait for GitHub, and a channel that is down doesn't hold up the build.
    void this.deps.alerts?.raise(key, alert).catch((error: unknown) => {
      console.error("Could not send the autopilot alert:", message(error));
    });
  }

  /**
   * Hands the goal back to you to refine: the issue gets the refine-goal label and a comment, and
   * labelling it ready again starts the next build, on the same branch if there is one.
   */
  private async handBack(
    build: Build,
    input: { note: string; comment: string; handback?: string; lockedTest?: string | null },
  ): Promise<void> {
    this.update(build, {
      state: "refine-goal",
      note: input.note,
      handback: input.handback ?? build.handback,
      lockedTest: input.lockedTest ?? null,
      pending: { label: LABELS.refineGoal.name, comment: input.comment },
    });
    this.alert(build, "Its goal is back with you to refine");
    await this.deliver(build);
    this.advise(build);
  }

  /**
   * Has a model lay an issue handed back to you out as options, with the one that best fits its
   * goal recommended, so the panel shows what you're deciding. It runs beside the builds and holds
   * none of them up. A build of an app's goal is left alone, since the app asks you about it.
   */
  private advise(build: Build): void {
    const state = HANDED_BACK.find((entry) => entry === build.state);
    if (!state || build.forApp || build.advice !== undefined) return;
    if (this.stopping || this.advising.has(build)) return;
    const work = this.layOut(build, state).finally(() => this.advising.delete(build));
    this.advising.set(build, work);
  }

  private async layOut(build: Build, state: (typeof HANDED_BACK)[number]): Promise<void> {
    let advice: QuestionAdvice | null;
    try {
      // The goal as the issue has it now, since you may have started on it.
      const { body } = JSON.parse(
        await this.gh(
          ["issue", "view", String(build.issue), "--repo", build.repo, "--json", "body"],
          build.folder,
        ),
      ) as { body?: string };
      const answer = await this.ask(
        advicePrompt({
          handback: {
            repo: build.repo,
            issue: build.issue,
            title: build.title,
            goal: goalOf(body ?? ""),
            state,
            note: build.note,
            details: build.handback,
            branch: resumable(build) ? build.branch : null,
          },
        }),
        {
          accept: parseAdvice,
          noAnswer: "no model laid out options",
          effort: ASK_EFFORT.youReview,
          replySchema: HANDBACK_ADVICE_SCHEMA,
          tag: buildTag(build, "advice"),
        },
      );
      this.live();
      advice = "why" in answer ? null : { ...answer.result, by: answer.label };
    } catch {
      // Shutting down leaves it to ask again at the next start; anything else isn't retried.
      if (this.stopping) return;
      advice = null;
    }
    // One labelled ready again or taken off the list meanwhile has no use for it.
    if (build.state !== state || !this.saved.builds.includes(build)) return;
    build.advice = advice;
    this.save();
  }

  /**
   * Makes the issue update a build still owes, one attempt at a time per build: a check retrying
   * it while the build itself delivers waits for that attempt, then finds nothing left to send.
   * Returns whether nothing is left.
   */
  private deliver(build: Build): Promise<boolean> {
    const before = this.delivering.get(build.id) ?? Promise.resolve(true);
    const attempt = before.then(() => this.deliverNow(build));
    this.delivering.set(build.id, attempt);
    void attempt.finally(() => {
      if (this.delivering.get(build.id) === attempt) this.delivering.delete(build.id);
    });
    return attempt;
  }

  /**
   * Makes the issue update a build still owes: its label, then its comment, each kept until it
   * succeeds so the next check retries only what's left. Returns whether nothing is left.
   */
  private async deliverNow(build: Build): Promise<boolean> {
    const pending = build.pending;
    if (!pending) return true;
    try {
      if (build.relabel === "asked") {
        const { why, done } = await this.movedOn(build);
        if (why || done) {
          const relabel = why ? "refused" : "done";
          this.update(build, { pending: null, relabel, handoffError: why });
          return true;
        }
      }
      if (pending.label !== null) {
        await this.relabel(build.repo, build.folder, build.issue, pending.label || null);
        pending.label = null;
        this.save();
      }
      if (pending.comment !== null) {
        await this.comment(build.repo, build.folder, build.issue, pending.comment);
      }
      if (build.relabel === "asked") build.relabel = "done";
      this.update(build, { pending: null, handoffError: null });
      return true;
    } catch (error) {
      if (!this.stopping) this.update(build, { handoffError: message(error) });
      return false;
    }
  }

  /**
   * Looks at a hand-back's issue right before labelling it ready: why it mustn't be, when it was
   * closed or relabelled since, or whether an earlier try that seemed to fail already did it.
   */
  private async movedOn(build: Build): Promise<{ why: string | null; done: boolean }> {
    const now = await this.issueNow({ name: build.repo }, build.issue, build.folder);
    if (!now.open) return { why: `#${build.issue} is closed on GitHub`, done: false };
    const given = (build.state === "refine-goal" ? LABELS.refineGoal : LABELS.needsYou).name;
    // That try may also have added the label without taking the old one off, so that's done again.
    if (now.ready && build.handoffError) return { why: null, done: !now.labels.includes(given) };
    const ours = Object.values(LABELS).map((label) => label.name as string);
    const other = now.labels.find((name) => name !== given && ours.includes(name));
    if (other) return { why: `#${build.issue} is now labelled ${other} on GitHub`, done: false };
    const why = `#${build.issue} is no longer labelled ${given} on GitHub`;
    return { why: now.labels.includes(given) ? null : why, done: false };
  }

  /** Builds a restart cut short go back to you, keeping their work on their branches. */
  private async recover(): Promise<void> {
    for (const build of this.saved.builds.filter((entry) => ACTIVE.includes(entry.state))) {
      if (build.state === "drafting") {
        await this.draftCutShort(
          build,
          "The dashboard stopped while autopilot was drafting a goal.",
        );
        continue;
      }
      let unsaved: string | null = null;
      if (build.worktree && existsSync(build.worktree)) {
        unsaved = await this.saveWork(build.worktree, "Save the work in progress");
      }
      const kept = build.branch
        ? ` Its work so far is on the local branch \`${build.branch}\`.`
        : "";
      const why = unsaved ? ` Its last changes couldn't be committed: ${unsaved}` : kept;
      await this.giveUp(
        build,
        `The dashboard stopped while this build was running.${why}`,
        "The dashboard restarted while it was building",
      );
      await this.close(build, build.worktree || null);
    }
    // Builds that ended, but whose cleanup a shutdown cut short, such as while the issue was
    // being updated: their work is saved and their worktree and session closed now.
    for (const build of this.saved.builds.filter((entry) => entry.cleanup)) {
      if (build.worktree && existsSync(build.worktree)) {
        const unsaved = await this.saveWork(build.worktree, "Save the work in progress");
        if (unsaved) {
          this.update(build, {
            note: `${build.note} Its last changes couldn't be committed: ${unsaved}`,
          });
        }
      }
      await this.close(build, build.worktree || null);
    }
  }

  /**
   * Runs the checks on commit `sha`, in order, stopping at the first that fails. A check that
   * leaves another commit or branch checked out fails too, even with the worktree clean, since
   * the checks after it, the judgement and the push would no longer be about the same commit.
   */
  private async runChecks(
    commands: string[],
    worktree: string,
    sha: string,
  ): Promise<CheckResult[]> {
    const results: CheckResult[] = [];
    const expected = await this.headState(worktree);
    let failed = false;
    for (const command of commands) {
      if (failed) {
        results.push({ command, status: "skipped", code: null, output: "" });
        continue;
      }
      this.live();
      const outcome = await this.deps.runCheck(command, worktree, this.controller.signal);
      const now = await this.headState(worktree);
      const moved =
        now.head !== sha || now.branch !== expected.branch
          ? `The check left ${now.branch ?? "a detached HEAD"} at ${now.head} checked out instead of ${expected.branch ?? "a detached HEAD"} at ${sha}. Checks mustn't commit, check out, reset or rebase: put the branch back on your work and make them stop.`
          : null;
      results.push({
        command,
        status: outcome.ok && !moved ? "passed" : "failed",
        code: outcome.code,
        output: moved ? `${outcome.output}\n\n${moved}`.trim() : outcome.output,
      });
      failed = !outcome.ok || moved !== null;
    }
    return results;
  }

  /** The commit and branch a worktree has checked out; branch is null for a detached HEAD. */
  private async headState(worktree: string): Promise<{ head: string; branch: string | null }> {
    const head = (await this.git(["rev-parse", "HEAD"], worktree)).trim();
    let branch: string | null = null;
    try {
      branch = (await this.git(["symbolic-ref", "-q", "--short", "HEAD"], worktree)).trim() || null;
    } catch {
      // Detached, unless the dashboard is shutting down.
      this.live();
    }
    return { head, branch };
  }

  /** A tool-free judgement of commit `sha` against the goal, by a maker that built none of it. */
  private async review(
    build: Build,
    info: RepoInfo,
    issue: Issue,
    goal: string,
    checks: string[],
    run: Run,
    sha: string,
  ): Promise<Review> {
    const none = (findings: string): Review => ({ verdict: "none", reviewer: null, findings });
    if (!build.builders) {
      return none(
        "an earlier build of this branch didn't record every model that worked on it, so none can be sure it isn't judging its own work",
      );
    }
    const { diff, leftOut } = await goalDiff(
      (args, input) => this.git(args, run.worktree, input),
      `origin/${info.base}...${sha}`,
    );
    // Taking in other work left this build's own change as it was, and the checks pass on both.
    if (run.met?.diff === diff) return run.met.review;
    if (diff.length > MAX_REVIEW_DIFF) {
      return none(
        `the diff is ${diff.length.toLocaleString("en")} characters, too large to review`,
      );
    }
    let metAt: { sha: string; changes: string | null } | null = null;
    if (run.met) {
      const since = await goalDiff(
        (args, input) => this.git(args, run.worktree, input),
        `${run.met.sha}..${sha}`,
      );
      const fits = diff.length + since.diff.length <= MAX_REVIEW_DIFF;
      metAt = { sha: run.met.sha, changes: fits ? since.diff : null };
    }
    const prompt = goalCheckPrompt({
      repo: info.name,
      issue,
      goal,
      checks,
      diff,
      leftOut,
      previous: this.previousVerdict(build, goal),
      metAt,
    });
    const answer = await this.ask(prompt, {
      accept: parseVerdict,
      noAnswer: "no model that didn't build it gave a verdict",
      effort: ASK_EFFORT.decides,
      avoid: new Set(build.builders),
      tag: buildTag(build, "goal check"),
      // Asked first, so a fix is judged by the model that asked for it when it's free.
      ...(build.lastVerdict?.backend && { prefer: build.lastVerdict.backend }),
    });
    if ("why" in answer) {
      return { ...none(answer.why), askAgain: true, ...(answer.blocked && { blocked: true }) };
    }
    const review: Review = { ...answer.result, reviewer: answer.label, backend: answer.backend };
    const findings = head(review.findings, MAX_EARLIER_FINDINGS);
    this.update(build, { lastVerdict: { ...review, findings, goalHash: goalHash(goal) } });
    if (review.verdict === "met") run.met = { diff, review, sha };
    return review;
  }

  /**
   * The last verdict on the branch's work, for its next goal check, or null when the goal was
   * edited since: its findings may be on points that are gone, which a judge shown only the new
   * goal can't tell from ones that still count.
   */
  private previousVerdict(build: Build, goal: string): Review | null {
    const { lastVerdict } = build;
    return lastVerdict?.goalHash === goalHash(goal) ? lastVerdict : null;
  }

  /**
   * Why the issue's next build would find no model to judge it, as its last one did, or null when
   * one could now or the last build didn't stop for that. It asks the router about the branch's
   * diff as the build would, without starting one, so waiting for a judge costs no build.
   */
  private async judgeWaits(
    build: Build,
    info: RepoInfo,
    repo: AutopilotRepo,
    issue: Issue,
  ): Promise<string | null> {
    const goal = goalOf(issue.body);
    if (!build.noJudge || build.reuse !== "judge" || !build.builders || !goal) return null;
    try {
      const { diff, leftOut } = await goalDiff(
        (args, input) => this.git(args, build.folder, input),
        `origin/${info.base}...refs/heads/${build.branch}`,
      );
      const checks = repo.checks;
      const previous = this.previousVerdict(build, goal);
      const prompt = goalCheckPrompt({
        repo: info.name,
        issue,
        goal,
        checks,
        diff,
        leftOut,
        previous,
      });
      const picked = await askable(
        this.deps.engine,
        prompt,
        new Set(build.builders),
        this.controller.signal,
      );
      return "why" in picked ? picked.why : null;
    } catch {
      // The build finds out for itself, such as when the branch has gone.
      this.live();
      return null;
    }
  }

  /**
   * Holds an issue whose build would find no model to judge it. Its record says why, and it starts
   * once one is free: on a later check while it's labelled ready, or the orchestrator's next try.
   */
  private waitForJudge(build: Build, why: string): Build {
    const note = `Waiting for a model to check the goal: ${why}. The build starts once one is free.`;
    if (build.note !== note || build.noJudge !== why) this.update(build, { note, noJudge: why });
    return build;
  }

  /** A tool-free question to the best models, stopped with the dashboard. */
  private ask<T>(
    prompt: string,
    options: {
      accept: (text: string) => T | null;
      noAnswer: string;
      effort: Effort;
      replySchema?: Schema;
      avoid?: Set<string>;
      tag: CallTag;
      prefer?: string;
    },
  ) {
    return askModels(this.deps.engine, prompt, {
      ...options,
      clean: this.deps.clean,
      signal: this.controller.signal,
      live: () => this.live(),
      timeoutMs: this.config.askMinutes * 60_000,
    });
  }

  private async commitLeftovers(worktree: string, text: string): Promise<void> {
    // Asks for untracked files, so a status.showUntrackedFiles setting of yours can't hide new ones.
    const left = await this.git(["status", "--porcelain", "--untracked-files=normal"], worktree);
    if (!left.trim()) return;
    await this.git(["add", "--all"], worktree);
    await this.git(["commit", "-m", text], worktree);
  }

  /** Commits what's left in the worktree onto its branch. Returns why it couldn't, or null. */
  private async saveWork(worktree: string, text: string): Promise<string | null> {
    try {
      // A folder git didn't finish making a worktree of, such as when a shutdown cut it short,
      // has no repo of its own: git there would commit in whatever repo holds the folder.
      const top = (await this.git(["rev-parse", "--show-toplevel"], worktree)).trim();
      if (!sameFolder(top, worktree)) return "the folder isn't a git worktree of its own";
      await this.commitLeftovers(worktree, text);
      return null;
    } catch (error) {
      return message(error);
    }
  }

  /** Whether a worktree, such as the main checkout, has the branch checked out. */
  private async checkedOut(folder: string, branch: string): Promise<boolean> {
    const listed = await this.git(["worktree", "list", "--porcelain"], folder);
    return listed.split(/\r?\n/).some((line) => line.trim() === `branch refs/heads/${branch}`);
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

  /** A folder no earlier attempt used, so an old session can never point into a new build. */
  private freeWorktree(info: RepoInfo, issue: number): string {
    const stem = path.join(
      this.deps.worktrees,
      `${info.name.replace("/", "-")}-${issue}-${this.now().toString(36)}`,
    );
    let candidate = stem;
    for (let attempt = 2; existsSync(candidate); attempt += 1) candidate = `${stem}-${attempt}`;
    return candidate;
  }

  /**
   * Removes a worktree, which also deletes its ignored files such as node_modules. Git refuses
   * while it holds changes that aren't committed, and those are kept rather than lost. It looks
   * for them with a git status of its own, where your status.showUntrackedFiles could hide new files.
   */
  private async removeWorktree(
    folder: string,
    worktree: string,
  ): Promise<"removed" | "kept" | "stopped"> {
    try {
      await this.git(
        ["-c", "status.showUntrackedFiles=normal", "worktree", "remove", worktree],
        folder,
      );
      return "removed";
    } catch (error) {
      if (this.stopping) return "stopped";
      console.error(`Kept the worktree ${worktree}:`, message(error));
      return "kept";
    }
  }

  /** Sets the issue's autopilot label to `label`, or clears them all when it is null. */
  private relabel(repo: string, folder: string, issue: number, label: string | null) {
    const others = Object.values(LABELS)
      .map((entry) => entry.name)
      .filter((name) => name !== label)
      .flatMap((name) => ["--remove-label", name]);
    return this.gh(
      [
        "issue",
        "edit",
        String(issue),
        "--repo",
        repo,
        ...(label ? ["--add-label", label] : []),
        ...others,
      ],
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
  private git(args: string[], cwd: string, input?: string): Promise<string> {
    this.live();
    const env = {
      ...withoutSecrets(this.deps.env ?? process.env, { keepGithubTokens: true }),
      GIT_TERMINAL_PROMPT: "0",
    };
    return this.deps.exec("git", args, { cwd, env, ...(input !== undefined && { input }) });
  }

  /**
   * How long a command that has to end by `until` may run, never longer than any other may, so
   * one that hangs early on leaves time to try again. Throws when no time is left.
   */
  private timeLeft(until?: number): number | undefined {
    if (until === undefined) return undefined;
    const left = until - this.now();
    if (left <= 0) throw new Error("There was no time left to ask GitHub");
    return Math.min(left, EXEC_TIMEOUT_MS);
  }

  /** Runs gh, for up to `timeoutMs` when given, or else as long as any command may run. */
  private gh(args: string[], cwd: string, input?: string, timeoutMs?: number): Promise<string> {
    this.live();
    const env = {
      ...withoutSecrets(this.deps.env ?? process.env, { keepGithubTokens: true }),
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
    };
    return this.deps.exec("gh", args, { cwd, env, input, timeoutMs });
  }
}
