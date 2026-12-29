import type {
  Account,
  AccountHeadroom,
  Attachment,
  Backend,
  ChatMessage,
  Effort,
  FailureKind,
  GenerateInput,
  LimitUsage,
  OutputEvent,
  StepEvent,
} from "model-backends";

// The connection layer's types come from model-backends; this file adds the router's own.
export { BackendError, EFFORTS } from "model-backends";
export type {
  Account,
  AccountHeadroom,
  Adapter,
  AdapterName,
  Attachment,
  ChatMessage,
  Effort,
  FailureKind,
  LimitRule,
  LimitUsage,
  LimitWindow,
  LiveUsageConfig,
  LiveUsageSource,
  OutputEvent,
  StepEvent,
  UsageWindow,
} from "model-backends";

export const TASKS = [
  "chat",
  "code",
  "reasoning",
  "writing",
  "summarize",
  "vision",
  "document",
  "audio",
  "image-gen",
] as const;
export type Task = (typeof TASKS)[number];

/** Input types that only some backends can read. */
export type InputMode = Extract<Task, "vision" | "document" | "audio">;

export const PRIORITIES = ["balanced", "quality", "cheap", "fast"] as const;
export type Priority = (typeof PRIORITIES)[number];

export type Complexity = 1 | 2 | 3;

/** How big a planned goal is, as the app orchestrator's planner sizes it. */
export const GOAL_SIZES = ["small", "medium", "large"] as const;
export type GoalSize = (typeof GOAL_SIZES)[number];

/** What a request costs once its input is long, in USD per million tokens. */
export interface LongContextPrice {
  /** A request with more input tokens than this pays these rates for all its tokens. */
  above: number;
  input: number;
  /** For input read from the prompt cache. Left out, it costs the same as the rest. */
  cachedInput?: number;
  /** For input written to the prompt cache. Left out, it costs the same as the rest. */
  cacheWrite?: number;
  output: number;
}

/** A backend with the scores the router ranks it by, read from the config's backend extras. */
export interface RoutedBackend extends Backend {
  trust: "high" | "low";
  skills: Partial<Record<Task, number>>;
  speed: number;
  bias: number;
  requestWeight: number;
  /**
   * Added because its provider lists the model and the config doesn't have it. It has no skill
   * scores, so you can pick it but routing never chooses it.
   */
  fromProvider?: boolean;
  /**
   * What input read from the prompt cache costs, in USD per million tokens, for a request that
   * `price` applies to. Left out, it costs the same as the rest of the input.
   */
  cachedInputPrice?: number;
  /** The same for input written to the prompt cache, where its provider charges more for that. */
  cacheWritePrice?: number;
  /** Left out when the provider charges `price` whatever the size of the input. */
  longContextPrice?: LongContextPrice;
  /** The model id to look up in Artificial Analysis's list, when it differs from model. */
  benchmarkModel?: string;
}

/** What Artificial Analysis measured for a candidate's model. */
export interface CandidateBenchmark {
  /** The model's name there, effort included, such as "GPT-6.2 Astra (Max)". */
  name: string;
  effort: Effort | null;
  /** The Artificial Analysis Intelligence Index, or null when not measured. */
  intelligence: number | null;
  /** Mean output tokens per second on the provider's API, or null when not measured. */
  tokensPerSecond: number | null;
}

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** The folder it starts in. Without one, it starts in the switchboard's own folder. */
  cwd?: string;
}

export interface RouterConfig {
  decisionBackends: string[];
  decisionTimeoutMs: number;
  reserve: number;
  maxFallbacks: number;
}

export interface WorkspacesConfig {
  /** Absolute folders whose subfolders are offered when you pick a folder to work in. */
  roots: string[];
}

/** A repo autopilot watches: its local folder and the commands that check a build. */
export interface AutopilotRepo {
  /** The repo's main checkout, as an absolute path. Builds run in worktrees made from it. */
  folder: string;
  /** Run in order in the build's worktree; the first that fails stops the rest. */
  checks: string[];
  /**
   * Paths no build may add, change, rename or delete, such as acceptance tests: a file, or a
   * folder ending in `/`, relative to the repo with `/` between folders.
   */
  locked?: string[];
  /** Whether a build merges its own pull request once the checks pass and the goal is met. */
  autoMerge?: boolean;
  /**
   * The branch builds start from and merge into: the repo's default one, unless the app
   * orchestrator keeps its work in a repo of yours on another.
   */
  base?: string;
}

/**
 * Autopilot builds issues labelled `autopilot: ready` into pull requests that meet the goal in
 * each issue, drafting one for you to refine when an issue has none. Off unless enabled.
 */
export interface AutopilotConfig {
  enabled: boolean;
  repos: AutopilotRepo[];
  pollMs: number;
  /** Builds in progress at once, across every repo. */
  maxRunning: number;
  /** Your cap on builds started in any 24 hours. */
  maxPerDay: number;
  /**
   * How many times a build goes back to the agent with failed checks or unmet goal points before
   * the goal comes back to you.
   */
  fixRounds: number;
  /** GitHub logins allowed to label an issue ready. Empty means the one `gh` is signed in as. */
  labelers: string[];
  /**
   * How long one model may take over a question with no tools: a goal draft, a verdict, and the
   * app orchestrator's plans, rewrites and judgements. Past it, the next model is asked.
   */
  askMinutes: number;
}

/** The app orchestrator: whole apps built from a charter you write, in repos it makes. */
export interface AppsConfig {
  /** Where new app repos are made, each in a folder named after the app. */
  folder: string;
  /** Whether the GitHub repos it makes are private. */
  private: boolean;
  /** Goals one app may file before it asks you whether to go on. */
  maxGoals: number;
  /** Builds and rewrites a goal gets before it comes to you. */
  goalTries: number;
  /**
   * Goals a plan queues beyond the ones it starts, each started as what it needs merges, with no
   * plan in between. 0 plans again after every merge.
   */
  planAhead: number;
}

export interface Config {
  router: RouterConfig;
  accounts: Map<string, Account>;
  /** Accounts whose liveUsage.spendCredits is true: they may spend credits once the plan is out. */
  creditAccounts: Set<string>;
  backends: RoutedBackend[];
  mcpServers: McpServerConfig[];
  workspaces: WorkspacesConfig;
  autopilot: AutopilotConfig;
  apps: AppsConfig;
}

export interface RunHints {
  priority?: Priority;
  /** A backend id, or "auto"/undefined to let the router choose. */
  backend?: string;
  /** An effort level, or "auto"/undefined to match it to the prompt. */
  effort?: Effort | "auto";
  task?: Task;
  private?: boolean;
  useDecisionModel?: boolean;
  /**
   * A library prompt the page put into the prompt, so the router can tell it apart from your
   * own words. Ignored unless the prompt still contains `text` unchanged.
   */
  library?: { name: string; text: string };
  /**
   * Fixed instructions wrapped around the request, such as autopilot's build rules. The decision
   * model, the task and the complexity all go by the request without them, so they don't make
   * every prompt they wrap look long and hard. Ignored unless the prompt still contains `text`
   * unchanged.
   */
  frame?: { name: string; text: string };
  /** Why the effort is what it is, shown beside it on the reply, such as "goal sized small". */
  effortReason?: string;
}

/**
 * What a run is for, so the ledger can sum what it used: a job, such as one autopilot build, and
 * the stage of it, such as "goal check". Labels only, never prompt text.
 */
export interface CallTag {
  job: string;
  stage: string;
}

export interface RunRequest {
  messages: ChatMessage[];
  attachments?: Attachment[];
  hints?: RunHints;
  /**
   * An absolute path to work in. Set, the run is in agent mode: only CLI backends take it, and
   * they run inside this folder with their tools on. Unset, it is a tool-free chat.
   */
  folder?: string;
  /**
   * Agent mode only: no one is reading this run, as in an autopilot build or an orchestrator
   * setup run. Claude Code then runs lean: its default output style, MCP servers only from the
   * folder's own .mcp.json and from here, and a prompt cache shared across worktrees. Hooks and CLAUDE.md still load.
   * Copilot runs without its built-in MCP servers, and Codex uses cached web search, not live, and
   * keeps less of each tool's output.
   */
  unattended?: boolean;
  /**
   * Unattended runs only: the check commands of the repo in `folder`, such as `npm test`. Claude
   * Code gives the agent only the end of their output (see src/trim-checks.ts).
   */
  checks?: string[];
  /**
   * Runs only the model in hints.backend, with no fallback even on a limit, as a rerun does: you
   * asked for that model's answer to compare. A model picked in the Model menu falls back on a
   * limit instead.
   */
  alone?: boolean;
  /**
   * Chats only: a JSON Schema for the reply. Claude Code, Codex and the Anthropic and
   * OpenAI-compatible APIs hold the reply to it; the others go by the prompt alone, as does one
   * that turns the schema down.
   */
  replySchema?: Record<string, unknown>;
  /** What the run is for. Every call it makes, choosing the model included, carries it. */
  tag?: CallTag;
  /**
   * Set on every turn of one agent's work, such as an autopilot build's rounds, so each turn can
   * carry on from the last. Each CLI keeps its own session and reports it in a `session` event.
   * With a backend, from the turn before, the turn stays on it without asking the decision model,
   * carries on its session, and moves to another backend only on a limit or a failed sign-in.
   */
  thread?: Thread;
}

/** Where one agent's work left off: the backend of its last turn, and that CLI's session. */
export interface Thread {
  backend?: string;
  session?: string;
}

/** What the engine hands an adapter: the package's input plus what the router knows. */
export interface RoutedInput extends GenerateInput {
  task: Task | "router";
  complexity: Complexity;
  /** Decision models only: the typed questions to answer, in place of messages. */
  decision?: DecisionRequest;
  /** For the ledger only; adapters ignore it. */
  tag?: CallTag;
}

/** A model-backends adapter, called with a routed backend and input. */
export type RoutedAdapter = (
  backend: RoutedBackend,
  input: RoutedInput,
) => AsyncIterable<OutputEvent>;

/** A Decisions API request body without the model: context plus typed questions. */
export interface DecisionRequest {
  state: unknown;
  questions: Record<string, unknown>;
}

/**
 * What routing does with an account's prepaid credit balance: "off" never spends it, "standby"
 * may once the plan is used up, and "spending" means the plan is used up, so any call spends it.
 */
export type CreditUse = "off" | "standby" | "spending";

/**
 * Headroom with where its limits came from: the provider, or caps the user set in the config.
 * With neither, limits is empty and the account counts as unlimited until the provider says so.
 */
export interface AccountUsage extends AccountHeadroom {
  source: "provider" | "config";
  /** When the provider's numbers were last read successfully. */
  checkedAt: number | null;
  /** Why live usage could not be read, when the account has it configured. */
  liveError: string | null;
  /** While the provider is rate-limiting usage reads, when it will next be asked. */
  liveRetryAt: number | null;
  /**
   * The plan the provider says the account is on, as it names it, such as Codex's "pro". Null
   * when it hasn't said, or there is no recent reading.
   */
  plan: string | null;
  /**
   * The provider's limits that have reset since they were read. They are left out of limits, since
   * nothing says how much of the new window is used; the account counts as available on them.
   */
  resetLimits: LimitUsage[];
  credits: CreditUse;
  /**
   * Why an account with no recent reading is stopped, so routing it can't spend credits: its plan
   * was used up when last read, or it may not spend credits and its usage either hasn't been read
   * since the dashboard started or was last read too long ago to trust. Null when none stops it.
   */
  stop: "used-up" | "unread" | "stale" | null;
  /** When a plan that was used up when last read resets, or null when that isn't known. */
  planBackAt: number | null;
}

export interface Candidate {
  id: string;
  label: string;
  account: string;
  score: number;
  skill: number;
  /** 1 when the account reports no numbers, so it counts as available; see quotaKnown. */
  headroom: number;
  /** False when neither the provider nor a cap of yours gives usage numbers for the account. */
  quotaKnown: boolean;
  /** "credits" when the plan is used up and the account opted in to spending its balance. */
  costClass: "free" | "subscription" | "metered" | "credits";
  /**
   * The model's list price in USD per million tokens, from OpenRouter's model list or the
   * config. It measures how heavy the model is, also for subscriptions. Null when unknown.
   */
  listPrice: { input: number; output: number } | null;
  /** The effort it would run at for this prompt, or null when it has no effort setting. */
  effort: Effort | null;
  /** The model's benchmark from Artificial Analysis, or null when there is none. */
  benchmark: CandidateBenchmark | null;
}

export interface Decision {
  task: Task;
  complexity: Complexity;
  priority: Priority;
  backend: string;
  label: string;
  /** The chosen backend's effort. Each fallback picks its own. */
  effort: Effort | null;
  reason: string;
  decidedBy: string;
  private: boolean;
  privateReasons: string[];
  fallbacks: string[];
  candidates: Candidate[];
  excluded: {
    id: string;
    label: string;
    reason: string;
    /** Only the guess at the task rules it out, so it still takes the prompt when you pick it. */
    offTask?: boolean;
  }[];
}

export type RunEvent =
  | { type: "injected"; text: string }
  | { type: "decision"; decision: Decision }
  | {
      type: "attempt";
      backend: string;
      label: string;
      attempt: number;
      effort: Effort | null;
      /** Why it runs at that effort, when the run was told. */
      effortReason?: string;
      /** So a page that opens mid-run can show how long the model has been working. */
      startedAt: number;
    }
  | {
      type: "fallback";
      from: string;
      reason: string;
      /** The reply so far is dropped: a limit cut it off, and the next model answers in full. */
      restart?: boolean;
    }
  | StepEvent
  /** The CLI session a backend kept for a thread, so the next turn can carry it on. */
  | { type: "session"; backend: string; id: string }
  | { type: "text"; text: string }
  | { type: "image"; mime: string; data: string }
  | {
      type: "done";
      backend: string;
      label: string;
      inputTokens: number;
      outputTokens: number;
      usd: number;
      latencyMs: number;
      estimated: boolean;
    }
  | { type: "error"; message: string; kind?: FailureKind };
