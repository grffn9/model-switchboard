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

/** Reasoning effort levels, lowest first. Each backend lists the ones its model accepts. */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export type Complexity = 1 | 2 | 3;
export type LimitWindow = "minute" | "hour" | "5h" | "day" | "week" | "month";
export type AdapterName =
  "copilot" | "agy" | "claude-cli" | "codex" | "openai" | "gemini" | "anthropic" | "decisions";

export interface LimitRule {
  window: LimitWindow;
  requests?: number;
  tokens?: number;
  usd?: number;
}

export type LiveUsageSource = "copilot" | "claude" | "codex";

/** Where to read an account's real usage from its provider, instead of estimating it. */
export interface LiveUsageConfig {
  source: LiveUsageSource;
  /**
   * Claude and Codex: the CLAUDE_CONFIG_DIR or CODEX_HOME folder whose sign-in to read.
   * Empty means the CLI's default, ~/.claude or ~/.codex.
   */
  configDir?: string;
}

export interface Account {
  id: string;
  label: string;
  kind: "subscription" | "api" | "free";
  /** Estimates the ledger checks. Used only while live usage is off or unreadable. */
  limits: LimitRule[];
  liveUsage?: LiveUsageConfig;
  /**
   * What a provider limit error pauses: the whole account, or only the model that hit it, for
   * providers that keep a separate quota per model, as Antigravity does.
   */
  limitScope: "account" | "model";
}

export interface Backend {
  id: string;
  label: string;
  account: string;
  adapter: AdapterName;
  /** May contain {effort}, for providers whose model ids name the effort level. */
  model: string;
  /** Effort levels the model accepts, lowest first. Empty means the provider's default only. */
  efforts: Effort[];
  trust: "high" | "low";
  skills: Partial<Record<Task, number>>;
  speed: number;
  bias: number;
  requestWeight: number;
  price: { input: number; output: number };
  requiresEnv: string[];
  env: Record<string, string>;
  command?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  /** OpenAI-compatible and Decisions only: extra request fields, such as OpenRouter's provider. */
  extraBody?: Record<string, unknown>;
}

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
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

export interface Config {
  router: RouterConfig;
  accounts: Map<string, Account>;
  backends: Backend[];
  mcpServers: McpServerConfig[];
  workspaces: WorkspacesConfig;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface Attachment {
  name: string;
  mime: string;
  /** Base64 without a data: prefix. */
  data: string;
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
   * Runs only the model in hints.backend, with no fallback even on a limit, as a rerun does: you
   * asked for that model's answer to compare. A model picked in the Model menu falls back on a
   * limit instead.
   */
  alone?: boolean;
}

export interface GenerateInput {
  messages: ChatMessage[];
  attachments: Attachment[];
  task: Task | "router";
  complexity: Complexity;
  /** One of the backend's efforts, or undefined for the provider's default. */
  effort?: Effort;
  signal: AbortSignal;
  maxOutputTokens?: number;
  /** Decision models only: the typed questions to answer, in place of messages. */
  decision?: DecisionRequest;
  /** CLI backends only: the folder to work in with tools on. Unset means tool-free. */
  folder?: string;
  /** Your custom instructions from setup, sent as the system prompt. Unset or blank for none. */
  instructions?: string;
}

/** A Decisions API request body without the model: context plus typed questions. */
export interface DecisionRequest {
  state: unknown;
  questions: Record<string, unknown>;
}

/**
 * One thing an agent did, such as "Edited src/login.ts", or what it said between tool calls
 * (tool "message"). Progress only: never part of the answer or sent back to a model.
 */
export interface StepEvent {
  type: "step";
  tool: string;
  summary: string;
}

export type OutputEvent =
  | StepEvent
  | { type: "text"; text: string }
  | { type: "image"; mime: string; data: string }
  | { type: "usage"; inputTokens: number; outputTokens: number };

export type Adapter = (backend: Backend, input: GenerateInput) => AsyncIterable<OutputEvent>;

export type FailureKind =
  "rate_limit" | "auth" | "unavailable" | "timeout" | "bad_request" | "refused" | "cancelled";

export class BackendError extends Error {
  readonly kind: FailureKind;
  readonly retryAfterMs?: number;

  constructor(kind: FailureKind, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "BackendError";
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * A provider limit's window. "balance" is a prepaid credit balance with no total, such as Codex
 * credits: limit is the amount left, nothing counts as used, and remaining is 1 until it is gone.
 */
export type UsageWindow = LimitWindow | "balance";

export interface LimitUsage {
  window: UsageWindow;
  /** credits and percent come only from providers; the ledger counts requests, tokens and usd. */
  metric: "requests" | "tokens" | "usd" | "credits" | "percent";
  used: number;
  limit: number;
  remaining: number;
  resetsAt: number | null;
  /**
   * Set when the limit belongs to one model, by the provider's id for it, such as one of
   * Codex's per-model limits. It stops only that model; unset, it covers the whole account.
   */
  model?: string;
  /**
   * Set when model is a family name rather than an id, such as Claude's "Fable" weekly limit.
   * It then covers every model whose id names that family, such as claude-fable-5-2.
   */
  modelFamily?: boolean;
}

export interface AccountHeadroom {
  account: string;
  /** Lowest remaining share across the account's limits, from 0 to 1. */
  headroom: number;
  limits: LimitUsage[];
  cooldownUntil: number | null;
  cooldownReason: string | null;
}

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
  costClass: "free" | "subscription" | "metered";
  /**
   * The model's list price in USD per million tokens, from OpenRouter's model list or the
   * config. It measures how heavy the model is, also for subscriptions. Null when unknown.
   */
  listPrice: { input: number; output: number } | null;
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
  excluded: { id: string; label: string; reason: string }[];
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
