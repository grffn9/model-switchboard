import { statSync } from "node:fs";
import path from "node:path";
import {
  callEffort,
  checkBackend,
  EFFORT_SLOT,
  findCommand,
  forgetCliSession,
  isLocalBackend,
  limitCoversModel,
  lookupOnce,
  modelHeadroom,
  windowStart,
} from "model-backends";
import type { LiveUsage, LocalServers, TokenUsage, UsageLedger } from "model-backends";
import { credentialInUse } from "./claude-credentials.ts";
import { callCost, callsSince, costGap, isBilled } from "./costs.ts";
import type { CostGaps, GapCall, GapReader } from "./costs.ts";
import { creditUse, hasCredits, hasReset, planBackAt, READING_TRUST_MS } from "./credits.ts";
import { chooseEffort } from "./effort.ts";
import { LOCAL_MODEL_RECHECK_MS, missingLocalModel } from "./local-models.ts";
import type { McpHub } from "./mcp.ts";
import { applyModelLists } from "./model-lists.ts";
import type { ModelListSource } from "./model-lists.ts";
import { listPriceFor } from "./pricing.ts";
import type { Benchmarks } from "./benchmarks.ts";
import type { PriceList } from "./pricing.ts";
import { detectSensitive } from "./privacy.ts";
import {
  buildDecisionPrompt,
  blendPick,
  buildDecisionQuestions,
  canHandle,
  canWorkInFolder,
  classify,
  classifyAsText,
  classifyFor,
  DECISION_SHORTLIST,
  estimateComplexity,
  fallbackOrder,
  inputModes,
  parseDecisionAnswers,
  parseVerdict,
  pickable,
  quotaFloor,
  rankCandidates,
  taskSize,
  wouldWasteCredits,
} from "./router.ts";
import type { DecisionInput, RankInput, Verdict } from "./router.ts";
import type { UsedUpPlans } from "./used-up-plans.ts";
import { unattendedSettings } from "./trim-checks.ts";
import { BackendError, EFFORTS, PRIORITIES, TASKS } from "./types.ts";
import type {
  Account,
  AccountUsage,
  Attachment,
  CallTag,
  Candidate,
  ChatMessage,
  Complexity,
  Config,
  Decision,
  Effort,
  FailureKind,
  InputMode,
  LimitUsage,
  LimitWindow,
  OutputEvent,
  Priority,
  RoutedAdapter,
  RoutedBackend,
  RoutedInput,
  RunEvent,
  RunRequest,
  Task,
  Thread,
} from "./types.ts";

const RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const CLI_RATE_LIMIT_COOLDOWN_MS = 60 * 60_000;
const AUTH_COOLDOWN_MS = 60 * 60_000;
const AUTH_REASON = "Sign-in or API key rejected";
const MODEL_BLOCK_MS = 6 * 60 * 60_000;
/**
 * A provider that doesn't have the model. Besides the usual wordings, that covers:
 * - Codex's "model is not supported when using Codex with a ChatGPT account"
 * - the Claude API's not_found_error, whose message is then only "model: {name}"
 * - Claude Code's "There's an issue with the selected model ({name}). It may not exist or ..."
 * Any other HTTP 404 counts too, except a not_found_error about something else, such as a file.
 */
const MODEL_MISSING = new RegExp(
  [
    /model\b.*\b(?:not available|not found|does not exist|not supported)/,
    /\bnot_found_error\W+(?:message\W+)?model:/,
    /issue with the selected model\b.*\bmay not exist/,
    /HTTP 404(?![\s\S]*\bnot_found_error\b)/,
  ]
    .map((wording) => wording.source)
    .join("|"),
  "i",
);
/**
 * A limit on one model, as in Codex's "You've hit your usage limit for {model}. Switch to another
 * model now". Codex uses the name "codex" for the plan's own limit, which covers every model.
 */
const MODEL_LIMIT = /usage limit for (?!codex\b)(\S+?)[.,]?\s+switch to another model/i;
/**
 * The word before "limit" in Claude Code's limit messages, as in "You've hit your Opus limit" or
 * "Fable limit reached". It names a model family only when it covers the failing model's id;
 * account-wide limits put words such as session, usage or spend there.
 */
const FAMILY_LIMIT =
  /\b(?:hit|reached) your ([a-z][\w.]*) limit\b|\b([a-z][\w.]*) limit reached\b/gi;
/**
 * A provider turning down the effort level rather than the prompt. Field names such as
 * reasoning_effort count too: `_` is a word character, so `\b` alone wouldn't find them.
 */
const EFFORT_REJECTED = /(?<![a-z\d])effort(?![a-z\d])|reasoning.?effort|thinking.?level/i;
/**
 * A CLI too old for the flag turning down the reply's schema, or a host that couldn't keep to it.
 * Any bad request counts too: hosts word theirs in too many ways, and asking again costs little.
 */
const SCHEMA_REJECTED = /schema|response.?format|structured.?output|\bJSON\b/i;

const FAILS_OVER: FailureKind[] = ["rate_limit", "auth", "unavailable", "timeout"];
/** A turn carrying on earlier work leaves its backend only when it can't take prompts at all. */
const CARRY_ON_FAILS_OVER: FailureKind[] = ["rate_limit", "auth"];
const MAX_ATTACHMENTS = 10;

export class RequestError extends Error {}

export interface EngineDeps {
  config: Config;
  ledger: UsageLedger;
  /** Finds calls with no full cost in the ledger's file. Without it, the ledger is read through. */
  gapReader?: Pick<GapReader, "since">;
  adapters: Record<string, RoutedAdapter>;
  mcp?: McpHub;
  liveUsage?: LiveUsage;
  /** Keeps used-up plans across restarts. Without it, they are remembered only while this runs. */
  usedUpPlans?: UsedUpPlans;
  /** Model list prices, read from OpenRouter; the config's prices fill in without it. */
  prices?: PriceList;
  /** Model benchmarks from Artificial Analysis; routing keeps to the config's without them. */
  benchmarks?: Benchmarks;
  /** Each account's models as its provider lists them. Without it, the config's list stands. */
  modelLists?: ModelListSource;
  /** Which model servers on this computer answer. Without it, they are taken to be running. */
  localServers?: LocalServers;
  env?: Record<string, string | undefined>;
  hasCommand?: (command: string) => boolean;
  now?: () => number;
  /** Deletes a CLI session a thread kept; model-backends' forgetCliSession without it. */
  forgetSession?: (backend: RoutedBackend, id: string) => Promise<void>;
}

/** What one call to a backend came to. */
interface CallResult {
  failure: BackendError | null;
  hasOutput: boolean;
  usage: { inputTokens: number; outputTokens: number };
  usd: number;
  latencyMs: number;
  estimated: boolean;
}

interface Prepared {
  messages: ChatMessage[];
  attachments: Attachment[];
  hints: NonNullable<RunRequest["hints"]>;
  lastText: string;
  /** What the task and complexity go by: the latest message without a frame around it. */
  sizedText: string;
  /** What the decision model reads: your words, any library prompt, the conversation so far. */
  decisionInput: DecisionInput;
  injected: boolean;
  /** Set for agent mode: the folder the CLI works in. */
  folder?: string;
  /** An agent run no one is reading, such as an autopilot build. */
  unattended: boolean;
  /** An unattended run's repo's check commands. */
  checks: string[];
  /** A rerun: the model you picked runs with no fallback. */
  alone: boolean;
  replySchema?: RunRequest["replySchema"];
  tag?: CallTag;
  /** One agent's turns: see RunRequest's thread. */
  thread?: Thread;
}

/** The longest job or stage label kept, since a label is never meant to hold text. */
const MAX_TAG = 200;

/** A run's tag when it is one, or undefined: it comes from the dashboard too, unchecked. */
function checkTag(value: unknown): CallTag | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { job, stage } = value as Record<string, unknown>;
  const label = (text: unknown) =>
    typeof text === "string" && text.length > 0 && text.length <= MAX_TAG;
  return label(job) && label(stage) ? { job: job as string, stage: stage as string } : undefined;
}

/** An agent may have changed files before it timed out, so it is not restarted elsewhere. */
const AGENT_FAILS_OVER: FailureKind[] = FAILS_OVER.filter((kind) => kind !== "timeout");

/** The folder a run works in, checked to be an existing folder given by its absolute path. */
export function checkFolder(value: unknown): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new RequestError("folder must be an absolute path");
  }
  const folder = path.resolve(value);
  try {
    if (statSync(folder).isDirectory()) return folder;
  } catch {
    // Reported below.
  }
  throw new RequestError(`folder not found: ${folder}`);
}

const estimateTokens = (text: string) => Math.ceil(text.length / 4);

/** A usage event's counts, without its type. */
function countsOf(event: Extract<OutputEvent, { type: "usage" }>): TokenUsage {
  const counts: TokenUsage & { type?: string } = { ...event };
  delete counts.type;
  return counts;
}

/** Whether a model family's limit, such as Claude's "Opus" weekly limit, covers a model id. */
function familyCovers(family: string, model: string): boolean {
  const limit: LimitUsage = {
    window: "week",
    metric: "percent",
    used: 100,
    limit: 100,
    remaining: 0,
    resetsAt: null,
    model: family,
    modelFamily: true,
  };
  return limitCoversModel(limit, model);
}

/** The model family a limit error names, as Claude Code words it, if it covers the model. */
function limitedFamily(message: string, model: string): string | null {
  for (const match of message.matchAll(FAMILY_LIMIT)) {
    const family = match[1] ?? match[2];
    if (family && familyCovers(family, model)) return family;
  }
  return null;
}

/** At most this many lines list the failures in an all-backends-failed error. */
const MAX_FAILURE_LINES = 5;
/** How many backends a line names before it counts the rest. */
const MAX_NAMED = 3;
/** How long one listed failure may be. */
const MAX_FAILURE_CHARS = 300;

/** Names, as in "A, B and C", naming at most MAX_NAMED and counting the rest, two or more. */
function nameList(names: string[]): string {
  if (names.length > MAX_NAMED + 1) {
    return `${names.slice(0, MAX_NAMED).join(", ")} and ${names.length - MAX_NAMED} more`;
  }
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
}

/**
 * The error for a run where every backend tried failed: each backend and its failure, with
 * backends that failed the same way together. One shared failure is given in full; a list of them
 * is kept short, one line each, so the reply's error block stays readable.
 */
function allFailedMessage(failures: { label: string; message: string }[]): string {
  // Keyed on the failure on one line, so failures that differ only in spacing go together.
  const groups = new Map<string, { message: string; names: string[] }>();
  for (const { label, message } of failures) {
    const key = message.replace(/\s+/g, " ").trim();
    const group = groups.get(key) ?? { message, names: [] };
    group.names.push(label);
    groups.set(key, group);
  }
  const entries = [...groups];
  if (entries.length === 1) {
    const [, { message, names }] = entries[0]!;
    return `All backends failed. ${nameList(names)}: ${message}`;
  }
  const shown =
    entries.length > MAX_FAILURE_LINES ? entries.slice(0, MAX_FAILURE_LINES - 1) : entries;
  const lines = shown.map(([line, { names }]) => {
    const clipped =
      line.length > MAX_FAILURE_CHARS ? `${line.slice(0, MAX_FAILURE_CHARS - 1).trimEnd()}…` : line;
    return `- ${nameList(names)}: ${clipped}`;
  });
  // Only ever two or more, since a single one left over is listed in place of this line.
  const rest = entries.slice(shown.length).reduce((sum, [, { names }]) => sum + names.length, 0);
  if (rest) lines.push(`- ${rest} more backends failed in other ways`);
  return ["All backends failed:", ...lines].join("\n");
}

/** What rules out a decision model's pick that its choice couldn't come from, as a noun phrase. */
function whyNotPickable(ranked: Candidate[], id: string, size: Complexity, floor: number): string {
  const pick = ranked.find((entry) => entry.id === id);
  if (!pick) return "an ineligible backend";
  if (wouldWasteCredits(ranked, id)) {
    return "a backend that would spend credits while others have quota left";
  }
  if (pick.headroom < floor) {
    return `a backend running low on quota${size === 3 ? " for a large task" : ""}`;
  }
  return `a backend outside the ${DECISION_SHORTLIST} top-scored`;
}

/**
 * Why a backend other than the decision model's own pick was chosen, when the model's
 * probabilities were blended with the scores. Only the backend that ranks first is called the top
 * score.
 */
function whyBlended(
  chosen: Candidate,
  ranked: Candidate[],
  pool: Candidate[],
  probabilities: Record<string, number>,
  task: Task,
  decider: string,
): string {
  if (chosen.id === ranked[0]?.id) return `Top score for ${task}`;
  if (pool.some((entry) => (probabilities[entry.id] ?? 0) > 0)) {
    return `Chosen on ${decider}'s probabilities and the scores together`;
  }
  // No say from the model, so the scores chose alone. The top score can only be missing from the
  // pool for its quota: a large task needs more left than ranking does.
  return `Best score for ${task} among backends with enough quota for a large task`;
}

/** The first of a prompt's own wording, chat and code that has backends, with their ranking. */
function firstRanked(
  wording: Task,
  rank: (task: Task) => Pick<Decision, "excluded"> & { ranked: Candidate[] },
) {
  for (const task of new Set<Task>([wording, "chat", "code"])) {
    const result = rank(task);
    if (result.ranked.length) return { task, ...result };
  }
  return null;
}

const HANDOFF_NOTE =
  "Note from Model Switchboard: another agent started this task in this folder and stopped " +
  "partway through, so some of the work may already be done. Check the folder's current state " +
  "first, for example with git status and git diff, then finish the task rather than starting over.";

/** The prompt for an agent taking over from one that stopped partway, in the same folder. */
function withHandoffNote(messages: ChatMessage[]): ChatMessage[] {
  const last = messages.at(-1) as ChatMessage;
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${HANDOFF_NOTE}` }];
}

/** Whether a CLI is on PATH, answered once per command within one check. */
type Lookup = (command: string) => boolean;

type Emit = (event: Exclude<OutputEvent, { type: "usage" }>) => void;

export class Engine {
  private readonly deps: EngineDeps;
  /** The config's backends plus the models providers list that the config doesn't have. */
  private all: RoutedBackend[] = [];
  private byId = new Map<string, RoutedBackend>();
  /** Config backends whose provider no longer lists their model, with why. */
  private unlisted = new Map<string, string>();
  /** Backends whose model the provider said it doesn't have, skipped until then, with why. */
  private readonly modelBlocks = new Map<string, { until: number; reason: string }>();
  /** When each local server's model list was last read, so a pulled model shows up soon. */
  private readonly localListedAt = new Map<string, number>();
  /**
   * When the plan of each account with credits has quota again, as of its last reading: 0 when it
   * had some left. It outlasts the reading, so an account doesn't look unused, and spend credits,
   * because its provider can't be read. An account not in it hasn't been read since this started.
   */
  private readonly planBackAt: Map<string, number>;
  /** Your custom instructions from setup, sent with every prompt. */
  private instructions = "";

  constructor(deps: EngineDeps) {
    this.deps = deps;
    // One that reset while this was off says nothing about what was used since, so it's dropped.
    this.planBackAt = this.stillUsedUp(deps.usedUpPlans?.load() ?? new Map());
    this.mergeModelLists();
  }

  /** Swaps in a reloaded config, such as after setup saves a key, without a restart. */
  setConfig(config: Config): void {
    this.deps.config = config;
    this.mergeModelLists();
  }

  /**
   * Lets the accounts that use these keys or sign-in folders be tried again, now that setup has
   * saved them: a pause for a rejected sign-in ends, and so do the skips of models the provider
   * said the account doesn't have. Limit pauses and your own pauses stay.
   */
  signInsChanged(names: ReadonlySet<string>): void {
    const accounts = new Set(
      this.deps.config.backends
        .filter((backend) =>
          [backend.apiKeyEnv, ...backend.requiresEnv].some((name) => name && names.has(name)),
        )
        .map((backend) => backend.account),
    );
    for (const id of accounts) {
      const account = this.deps.config.accounts.get(id) as Account;
      if (this.deps.ledger.headroom(account, this.now()).cooldownReason === AUTH_REASON) {
        this.deps.ledger.clearCooldown(id);
      }
    }
    for (const backend of this.all) {
      if (accounts.has(backend.account)) this.modelBlocks.delete(backend.id);
    }
  }

  /** Merges the providers' latest model lists into the config's backends. */
  private mergeModelLists(): void {
    const lists = this.deps.modelLists;
    const { backends, unlisted } = lists
      ? applyModelLists(
          this.deps.config.backends,
          this.deps.config.accounts,
          (account) => lists.get(account).models,
          (backend) => lists.canList(backend),
          (model) => this.deps.prices?.get(model) ?? null,
        )
      : { backends: this.deps.config.backends, unlisted: new Map<string, string>() };
    this.all = backends;
    this.unlisted = unlisted;
    this.byId = new Map(backends.map((backend) => [backend.id, backend]));
  }

  /** Sets the instructions sent to every model a prompt is routed to. Blank for none. */
  setInstructions(text: string): void {
    this.instructions = text.trim();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private account(backend: RoutedBackend): Account {
    return this.deps.config.accounts.get(backend.account) as Account;
  }

  /**
   * A fresh CLI lookup for one status check or routing decision. Each command is searched for
   * once within it, and again in the next one, so installing or removing a CLI is noticed.
   */
  private lookup(): Lookup {
    const env = this.deps.env ?? process.env;
    return lookupOnce(this.deps.hasCommand ?? ((command) => findCommand(command, env) !== null));
  }

  private availability(
    backend: RoutedBackend,
    has: Lookup,
  ): { available: boolean; reason?: string } {
    const block = this.modelBlocks.get(backend.id);
    if (block && block.until > this.now()) return { available: false, reason: block.reason };
    const unlisted = this.unlisted.get(backend.id);
    if (unlisted) return { available: false, reason: unlisted };
    return this.checkSetup(backend, has);
  }

  /** Whether a backend has its key, sign-in or CLI, or for a local one, its server running. */
  private checkSetup(backend: RoutedBackend, has: Lookup) {
    const env = this.deps.env ?? process.env;
    return checkBackend(backend, env, has, this.deps.localServers?.reason);
  }

  /** Returns why a backend cannot serve right now, or null if it can. */
  private blockedReason(backend: RoutedBackend, usage: AccountUsage, has: Lookup): string | null {
    const availability = this.availability(backend, has);
    if (!availability.available) return availability.reason ?? "Unavailable";
    if (usage.cooldownUntil !== null) return usage.cooldownReason ?? "Cooling down";
    const paused = this.deps.ledger.modelCooldown(backend.id, this.now());
    if (paused) return paused.reason;
    if (usage.stop === "unread") return "Its usage hasn't been read, so it might spend credits";
    if (usage.stop === "stale") {
      return "Its last usage reading is too old, so it might spend credits";
    }
    if (usage.headroom <= 0 && usage.credits !== "spending") return "Usage limit reached";
    const own = modelHeadroom(usage.limits, backend.model);
    if (own && own.remaining <= 0) return `Usage limit for ${own.model} reached`;
    return null;
  }

  /** What a backend has left: its account's headroom, or less if its model's own limit is lower. */
  private headroom(backend: RoutedBackend, usage: AccountUsage): number {
    const own = modelHeadroom(usage.limits, backend.model);
    return own ? Math.min(usage.headroom, own.remaining) : usage.headroom;
  }

  /**
   * Whether a backend's quota is known: a limit covers it, or its provider says it has none.
   * Otherwise it counts as available, but nothing is known, as for an Antigravity model whose
   * group agy doesn't list, or a plan whose windows have all reset since the last read. A credit
   * balance says nothing about such a plan.
   */
  private quotaKnown(backend: RoutedBackend, usage: AccountUsage): boolean {
    const covers = (limit: LimitUsage) => !limit.model || limitCoversModel(limit, backend.model);
    if (usage.resetLimits.some(covers)) {
      return usage.limits.some((limit) => limit.window !== "balance" && covers(limit));
    }
    if (!usage.limits.length) return usage.source === "provider";
    return usage.limits.some(covers);
  }

  /**
   * The most any of an account's set-up models has left. It is the account's own headroom, unless
   * every model has a lower limit of its own, as on Antigravity, whose limits are all per group.
   */
  private accountHeadroom(account: Account, usage: AccountUsage, has: Lookup): number {
    const left = this.all
      .filter(
        (backend) => backend.account === account.id && this.availability(backend, has).available,
      )
      .map((backend) => this.headroom(backend, usage));
    return left.length ? Math.max(...left) : usage.headroom;
  }

  /**
   * An account's usage. The provider's own numbers win when they can be read; otherwise the
   * ledger checks calls made here against any caps set in the config. Cooldowns apply either way.
   * A window that has reset since it was read no longer holds the account back.
   * An account that may not spend credits is stopped until its first reading, and again once the
   * last one is too old to trust, since its plan may be used up and nothing here would show it.
   */
  private usage(account: Account, now: number): AccountUsage {
    const ledger = this.deps.ledger.headroom(account, now);
    const live = account.liveUsage ? this.deps.liveUsage?.get(account.id) : undefined;
    const optedIn = this.deps.config.creditAccounts.has(account.id);
    const base = {
      checkedAt: live?.checkedAt ?? null,
      liveError: live?.error ?? null,
      liveRetryAt: live?.retryAt ?? null,
      plan: live?.plan ?? null,
    };
    if (!live?.limits) {
      const backAt = this.planBackAt.get(account.id);
      const usedUp = backAt !== undefined && backAt > now;
      const guarded = !usedUp && !optedIn && hasCredits(account);
      // The plan last had quota for sure when it was read or, if it was used up then, at its reset.
      const hadQuotaAt = Math.max(backAt ?? 0, live?.checkedAt ?? 0);
      const unread = guarded && backAt === undefined;
      const stale = guarded && !unread && now - hadQuotaAt >= READING_TRUST_MS;
      return {
        ...ledger,
        ...base,
        source: "config",
        resetLimits: [],
        credits: optedIn ? "standby" : "off",
        stop: usedUp ? "used-up" : unread ? "unread" : stale ? "stale" : null,
        planBackAt: usedUp && Number.isFinite(backAt) ? backAt : null,
        ...((usedUp || unread || stale) && { headroom: 0 }),
      };
    }
    const isReset = (limit: LimitUsage) => hasReset(limit, live.checkedAt, now);
    const limits = this.usedLimits(account, live.limits);
    // Only for the headroom: a reset window stays a plan window, and holds nothing back.
    const counted = live.limits.map((limit) =>
      isReset(limit) ? { ...limit, remaining: 1 } : limit,
    );
    return {
      ...ledger,
      ...base,
      source: "provider",
      limits: limits.filter((limit) => !isReset(limit)),
      resetLimits: limits.filter(isReset),
      stop: null,
      planBackAt: null,
      ...creditUse(counted, optedIn, live.error !== null),
    };
  }

  /** The plans of these that have no quota yet. */
  private stillUsedUp(plans: Map<string, number>): Map<string, number> {
    const now = this.now();
    return new Map([...plans].filter(([, backAt]) => backAt > now));
  }

  /** Remembers what the latest readings say about each plan that credits would pay for next. */
  private notePlans(): void {
    let read = false;
    for (const account of this.deps.config.accounts.values()) {
      const limits = hasCredits(account) && this.deps.liveUsage?.get(account.id).limits;
      if (!limits) continue;
      const { headroom } = creditUse(limits, false, false);
      this.planBackAt.set(account.id, headroom <= 0 ? planBackAt(limits) : 0);
      read = true;
    }
    if (read) this.deps.usedUpPlans?.save(this.stillUsedUp(this.planBackAt));
  }

  /** Drops a model's own limits when no backend on the account runs that model. */
  private usedLimits(account: Account, limits: LimitUsage[]): LimitUsage[] {
    const models = this.all
      .filter((backend) => backend.account === account.id)
      .map((backend) => backend.model);
    return limits.filter(
      (limit) => !limit.model || models.some((model) => limitCoversModel(limit, model)),
    );
  }

  /**
   * Reads provider usage, which local servers answer and, once a day, model list prices and
   * benchmarks.
   */
  async refreshUsage(has: Lookup = this.lookup()): Promise<void> {
    // First, since a server that isn't running has no models to list.
    await this.deps.localServers?.refresh(this.deps.config.backends);
    await Promise.all([
      this.deps.prices?.refresh(),
      this.deps.benchmarks?.refresh(),
      this.refreshLiveUsage(has),
      this.refreshModelLists(has),
    ]);
    // Again once prices are in, so a model a list added carries its price, not a stale one.
    this.mergeModelLists();
  }

  /**
   * Reads, when due, the model list of each account with a backend set up, and applies it. The
   * config's own backends are checked here, so a model the provider stopped listing still lets
   * its account be asked again.
   */
  private async refreshModelLists(has: Lookup): Promise<void> {
    const lists = this.deps.modelLists;
    if (!lists) return;
    const setUp = this.deps.config.backends.filter(
      (backend) => this.checkSetup(backend, has).available,
    );
    // A local server lists a model once it's pulled, so its list is read each minute, not hourly.
    const now = this.now();
    const local = setUp.filter(
      (backend) =>
        isLocalBackend(backend) &&
        now - (this.localListedAt.get(backend.account) ?? -Infinity) >= LOCAL_MODEL_RECHECK_MS,
    );
    await Promise.all([this.listLocal(local), lists.refresh(setUp)]);
    this.mergeModelLists();
  }

  /** Reads these local backends' model lists now. */
  private async listLocal(backends: RoutedBackend[]): Promise<void> {
    if (!this.deps.modelLists || !backends.length) return;
    for (const backend of backends) this.localListedAt.set(backend.account, this.now());
    await this.deps.modelLists.refresh(backends, true);
  }

  /**
   * Looks again at the models local servers have, so a model pulled since it was found missing
   * is used at once rather than after its skip ends.
   */
  async recheckLocal(): Promise<void> {
    for (const backend of this.all) {
      if (isLocalBackend(backend)) this.modelBlocks.delete(backend.id);
    }
    await this.deps.localServers?.refresh(this.deps.config.backends, true);
    const has = this.lookup();
    await this.listLocal(
      this.deps.config.backends.filter(
        (backend) => isLocalBackend(backend) && this.checkSetup(backend, has).available,
      ),
    );
    this.mergeModelLists();
  }

  /** Whether a local backend is skipped because its server doesn't have the model. */
  private localModelMissing(backend: RoutedBackend): boolean {
    if (!isLocalBackend(backend)) return false;
    const block = this.modelBlocks.get(backend.id);
    return (block !== undefined && block.until > this.now()) || this.unlisted.has(backend.id);
  }

  private async refreshLiveUsage(has: Lookup): Promise<void> {
    if (!this.deps.liveUsage) return;
    const accounts = [...this.deps.config.accounts.values()].filter(
      (account) =>
        account.liveUsage &&
        this.all.some(
          (backend) => backend.account === account.id && this.availability(backend, has).available,
        ),
    );
    await this.deps.liveUsage.refresh(accounts);
    this.notePlans();
  }

  /** Reads one account's provider usage now, skipping the refresh interval but not a rate limit. */
  async checkUsageNow(accountId: string): Promise<void> {
    const account = this.deps.config.accounts.get(accountId);
    if (!account) throw new RequestError(`Unknown account: ${accountId}`);
    if (!account.liveUsage || !this.deps.liveUsage) {
      throw new RequestError(`${account.label} has no provider usage to read`);
    }
    await this.deps.liveUsage.refresh([account], true);
    this.notePlans();
  }

  status() {
    const now = this.now();
    const has = this.lookup();
    const usage = new Map(
      [...this.deps.config.accounts.values()].map((account) => [
        account.id,
        this.usage(account, now),
      ]),
    );
    const accounts = [...this.deps.config.accounts.values()].map((account) => ({
      id: account.id,
      label: account.label,
      kind: account.kind,
      liveSource: account.liveUsage?.source ?? null,
      ...(usage.get(account.id) as AccountUsage),
      headroom: this.accountHeadroom(account, usage.get(account.id) as AccountUsage, has),
      costGaps: this.costGaps(account, usage.get(account.id) as AccountUsage, now),
    }));
    const backends = this.all.map((backend) => {
      const availability = this.availability(backend, has);
      const blocked = this.blockedReason(backend, usage.get(backend.account) as AccountUsage, has);
      return {
        id: backend.id,
        label: backend.label,
        account: backend.account,
        model: backend.model,
        efforts: backend.efforts,
        trust: backend.trust,
        tasks: Object.keys(backend.skills),
        /** Listed by its provider but not in the config: you can pick it, routing never does. */
        fromProvider: backend.fromProvider === true,
        /** Can work in a folder with tools on. */
        agent: canWorkInFolder(backend),
        /** Set up: its key, sign-in or CLI is present. */
        available: availability.available,
        /** What an available Claude API backend bills: its key's variable or its sign-in. */
        credential: availability.available
          ? credentialInUse(backend, this.deps.env ?? process.env)
          : null,
        /** Set up and its account can take a prompt right now. */
        ready: blocked === null,
        reason: blocked,
        /** What Artificial Analysis measured for its model, when it lists it. */
        benchmark: this.deps.benchmarks?.get(backend) ?? null,
        /** When a pause of this model alone ends, for accounts with per-model limits. */
        pausedUntil: this.deps.ledger.modelCooldown(backend.id, now)?.until ?? null,
        /** A local server doesn't have its model, so Check again can look once it's pulled. */
        localModelMissing: this.localModelMissing(backend),
      };
    });
    return {
      now,
      accounts,
      backends,
      benchmarks: this.deps.benchmarks?.status() ?? null,
      mcp: this.deps.mcp?.status() ?? [],
      recent: this.recentCalls(12),
    };
  }

  /** The latest calls, newest first, with the effort each ran at where it was kept. */
  private recentCalls(limit: number) {
    return this.deps.ledger.recent(limit).map((call) => ({
      ...call,
      /** The provider may have billed it, but never said for how much. */
      usageUnknown: this.unreported(call) === "unknown",
      /** Null when the model has no effort setting; "default" when it ran at its own. */
      effort: call.effort === "no-setting" ? null : (call.effort ?? null),
      /** False for a call made before efforts were kept, whose effort isn't known. */
      effortKnown: call.effort !== undefined,
    }));
  }

  /** What the ledger lacks for a billed call; see costGap. Null for calls that cost nothing. */
  private unreported(call: GapCall): keyof CostGaps | null {
    const backend = this.byId.get(call.backend);
    // A backend no longer in the config can't show its price, so it counts as billed.
    if (backend && !isBilled(backend, this.account(backend))) return null;
    return costGap(call);
  }

  /**
   * For each of an account's budgets, how many calls in its window have a cost the ledger can't
   * give in full, so the panel can say the amount used may be too low.
   */
  private costGaps(account: Account, usage: AccountUsage, now: number) {
    const gaps: Partial<Record<LimitWindow, CostGaps>> = {};
    const budgets = account.limits.filter((rule) => rule.usd !== undefined);
    if (!budgets.length || usage.source !== "config") return gaps;
    const starts = budgets.map((rule) => windowStart(rule.window, now));
    const since = Math.min(...starts);
    const calls: GapCall[] =
      this.deps.gapReader?.since(account.id, since) ??
      callsSince(this.deps.ledger, since).filter((call) => call.account === account.id);
    const cut = calls.map((call) => ({ ts: call.ts, gap: this.unreported(call) }));
    budgets.forEach((rule, index) => {
      const inWindow = cut.filter((call) => call.ts >= (starts[index] as number));
      gaps[rule.window] = {
        unknown: inWindow.filter((call) => call.gap === "unknown").length,
        partial: inWindow.filter((call) => call.gap === "partial").length,
      };
    });
    return gaps;
  }

  private async prepare(request: RunRequest, signal: AbortSignal): Promise<Prepared> {
    if (!Array.isArray(request.messages) || !request.messages.length) {
      throw new RequestError("messages must be a non-empty list");
    }
    const messages = request.messages.map((message) => {
      if (
        (message?.role !== "user" && message?.role !== "assistant") ||
        typeof message.content !== "string"
      ) {
        throw new RequestError("each message needs a role and text content");
      }
      return { role: message.role, content: message.content };
    });
    const last = messages.at(-1) as ChatMessage;
    if (last.role !== "user") throw new RequestError("the last message must be from the user");

    const attachments = request.attachments ?? [];
    if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) {
      throw new RequestError(`attach at most ${MAX_ATTACHMENTS} files`);
    }
    for (const file of attachments) {
      if (typeof file?.mime !== "string" || typeof file.data !== "string") {
        throw new RequestError("each attachment needs a mime type and base64 data");
      }
    }
    if (!last.content.trim() && !attachments.length) throw new RequestError("prompt is empty");

    const hints = request.hints ?? {};
    if (hints.priority && !PRIORITIES.includes(hints.priority)) {
      throw new RequestError(`priority must be one of ${PRIORITIES.join(", ")}`);
    }
    if (hints.task && !TASKS.includes(hints.task)) {
      throw new RequestError(`task must be one of ${TASKS.join(", ")}`);
    }
    if (hints.effort && hints.effort !== "auto" && !EFFORTS.includes(hints.effort)) {
      throw new RequestError(`effort must be auto or one of ${EFFORTS.join(", ")}`);
    }

    const folder = request.folder === undefined ? undefined : checkFolder(request.folder);

    const thread = request.thread;
    if (
      thread !== undefined &&
      (typeof thread !== "object" ||
        thread === null ||
        (thread.backend !== undefined && typeof thread.backend !== "string") ||
        (thread.session !== undefined && typeof thread.session !== "string"))
    ) {
      throw new RequestError("thread needs a backend id and a session id, if any");
    }

    const library = hints.library;
    if (
      library !== undefined &&
      (typeof library?.name !== "string" || typeof library.text !== "string")
    ) {
      throw new RequestError("library needs a prompt name and text");
    }
    const frame = hints.frame;
    if (
      frame !== undefined &&
      (typeof frame?.name !== "string" || typeof frame.text !== "string")
    ) {
      throw new RequestError("frame needs a name and text");
    }
    if (hints.effortReason !== undefined && typeof hints.effortReason !== "string") {
      throw new RequestError("effortReason must be text");
    }
    const { replySchema } = request;
    if (
      replySchema !== undefined &&
      (typeof replySchema !== "object" || replySchema === null || Array.isArray(replySchema))
    ) {
      throw new RequestError("replySchema must be a JSON Schema object");
    }

    // The decision model reads your own words apart from any library prompt framing them.
    const decisionInput: DecisionInput = {
      request: last.content,
      earlier: messages.slice(0, -1),
    };
    let injected = false;
    // A prompt named at the start, as a slash command or in words ("Load the … prompt").
    const expanded = (await this.deps.mcp?.expand(last.content, signal)) ?? null;
    if (expanded !== null) {
      last.content = expanded.text;
      injected = true;
      decisionInput.request = expanded.request;
      decisionInput.library = { name: expanded.name, text: expanded.template };
    } else if (library?.text.trim()) {
      const text = library.text.trim();
      const at = last.content.indexOf(text);
      if (at >= 0) {
        decisionInput.request = last.content.slice(0, at) + last.content.slice(at + text.length);
        decisionInput.library = { name: library.name, text };
      }
    }
    let sizedText = last.content;
    if (expanded === null && frame?.text.trim()) {
      const text = frame.text.trim();
      const at = last.content.indexOf(text);
      // Only fixed instructions, so the decision model isn't told of them: just the request.
      if (at >= 0) {
        sizedText = (last.content.slice(0, at) + last.content.slice(at + text.length)).trim();
        decisionInput.request = sizedText;
      }
    }
    return {
      messages,
      attachments,
      hints,
      lastText: last.content,
      sizedText,
      decisionInput,
      injected,
      folder,
      unattended: folder !== undefined && request.unattended === true,
      // It comes from the dashboard too, unchecked.
      checks: Array.isArray(request.checks)
        ? request.checks.filter((check) => typeof check === "string")
        : [],
      alone: request.alone === true,
      ...(folder === undefined && replySchema ? { replySchema } : {}),
      tag: checkTag(request.tag),
      ...(thread ? { thread: { ...thread } } : {}),
    };
  }

  private rank(
    task: Task,
    modes: InputMode[],
    priority: Priority,
    complexity: Complexity,
    isPrivate: boolean,
    inFolder: boolean,
    has: Lookup,
    effort: Prepared["hints"]["effort"],
    /** The task wasn't asked for, so it can't rule out the model in `picked`. */
    guessed: boolean,
    picked: string | null = null,
  ): { ranked: Candidate[]; excluded: Decision["excluded"] } {
    const now = this.now();
    const inputs: RankInput[] = [];
    const excluded: Decision["excluded"] = [];
    for (const backend of this.all) {
      // A model only its provider lists has no scores to rank it by, so it runs only when picked.
      const unscored = backend.fromProvider === true;
      if (unscored && backend.id !== picked) continue;
      const account = this.account(backend);
      const usage = this.usage(account, now);
      let reason = this.blockedReason(backend, usage, has);
      if (!reason && inFolder && !canWorkInFolder(backend)) {
        reason = "Has no tools to work in a folder";
      }
      if (!reason && isPrivate && backend.trust !== "high")
        reason = "Not trusted with private data";
      // A model you pick needs no task score, but nothing says it can read attachments.
      if (!reason && unscored && modes.length) {
        reason = "Not known to read attachments: add it to the config with scores for them";
      }
      let offTask = false;
      if (!reason && !unscored) {
        const unread = modes.find((mode) => !canHandle(backend, mode, []));
        if (unread) reason = `Cannot do ${unread}`;
        else if (!canHandle(backend, task, [])) {
          // One with no scores at all only makes routing decisions, so it can't be picked either.
          offTask = guessed && Object.values(backend.skills).some((skill) => skill > 0);
          if (!offTask || backend.id !== picked) reason = `Cannot do ${task}`;
        }
      }
      if (reason) {
        const entry = { id: backend.id, label: backend.label, reason };
        excluded.push(offTask ? { ...entry, offTask } : entry);
      } else {
        const quotaKnown = this.quotaKnown(backend, usage);
        inputs.push({
          backend,
          account,
          headroom: this.headroom(backend, usage),
          quotaKnown,
          spendingCredits: usage.credits === "spending",
          listPrice: listPriceFor(backend, this.all, this.deps.prices),
          benchmark: this.deps.benchmarks?.get(backend) ?? null,
        });
      }
    }
    const ranked = rankCandidates(
      inputs,
      task,
      priority,
      complexity,
      this.deps.config.router.reserve,
      inFolder,
      effort,
    );
    return { ranked, excluded };
  }

  /** Whether a ranking has nothing to take a prompt as chat or code. True of an empty one. */
  private onlyMakesImages(ranked: Candidate[]): boolean {
    return ranked.every(({ id }) => {
      const skills = this.byId.get(id)?.skills ?? {};
      return Boolean(skills["image-gen"]) && !skills.chat && !skills.code;
    });
  }

  private async askDecisionModel(
    input: DecisionInput,
    ranked: Candidate[],
    priority: Priority,
    isPrivate: boolean,
    inFolder: boolean,
    signal: AbortSignal,
    has: Lookup,
    tag: CallTag | undefined,
  ): Promise<{ verdict: Verdict; backend: RoutedBackend } | null> {
    const { decisionBackends, decisionTimeoutMs } = this.deps.config.router;
    const now = this.now();
    for (const id of decisionBackends) {
      const backend = this.byId.get(id) as RoutedBackend;
      if (isPrivate && backend.trust !== "high") continue;
      const usage = this.usage(this.account(backend), now);
      if (this.blockedReason(backend, usage, has)) continue;
      // Asked on every prompt, it would spend credits even on those routed elsewhere.
      if (usage.credits === "spending") continue;

      // Decision models answer typed questions; chat models get the same question as a prompt.
      const typed = backend.adapter === "decisions";
      const top = this.deps.benchmarks?.status().topIntelligence ?? null;
      const decision = typed
        ? buildDecisionQuestions(input, ranked, this.byId, priority, inFolder, top)
        : undefined;
      const prompt = typed
        ? ""
        : buildDecisionPrompt(input, ranked, this.byId, priority, inFolder, top);
      const timeout = AbortSignal.timeout(decisionTimeoutMs);
      const callSignal = AbortSignal.any([signal, timeout]);
      let output = "";
      try {
        const result = await this.call(
          backend,
          {
            messages: [{ role: "user", content: prompt }],
            attachments: [],
            task: "router",
            complexity: 1,
            // Choosing a backend is a quick classification, so it runs at the lowest level.
            effort: backend.efforts[0],
            signal: callSignal,
            maxOutputTokens: 300,
            decision,
            tag,
          },
          (event) => {
            if (event.type === "text") output += event.text;
          },
        );
        if (result.failure) continue;
      } catch {
        continue;
      }
      const verdict = typed ? parseDecisionAnswers(output) : parseVerdict(output);
      if (verdict) return { verdict, backend };
    }
    return null;
  }

  private async decide(prepared: Prepared, signal: AbortSignal): Promise<Decision> {
    const { hints, attachments, messages, sizedText } = prepared;
    // One lookup for the whole decision: ranking, the decision model and any re-rank.
    const has = this.lookup();
    await this.refreshUsage(has);
    const modes = inputModes(attachments);
    const privateReasons = detectSensitive(messages.map((message) => message.content).join("\n"));
    const isPrivate = Boolean(hints.private) || privateReasons.length > 0;
    const priority = hints.priority ?? "balanced";
    const inFolder = prepared.folder !== undefined;
    // Work in a folder is coding work, whatever the prompt's wording suggests.
    const fixedTask = hints.task ?? (inFolder ? "code" : undefined);
    let task = fixedTask ?? classify(sizedText, modes);
    let complexity = estimateComplexity(sizedText);
    const forced = hints.backend && hints.backend !== "auto" ? hints.backend : null;
    // A later turn of one agent's work stays where the work is, when nothing else was asked for.
    const carried = (!forced && inFolder && prepared.thread?.backend) || null;
    // You chose the model, so the guess at the task fits it, not the other way round.
    const yours = forced ? this.byId.get(forced) : undefined;
    if (yours && !fixedTask) task = classifyFor(yours, sizedText, modes);
    const guessed = hints.task === undefined;
    let { ranked, excluded } = this.rank(
      task,
      modes,
      priority,
      complexity,
      isPrivate,
      inFolder,
      has,
      hints.effort,
      guessed,
      forced ?? carried,
    );

    if (forced) {
      const backend = this.byId.get(forced);
      if (!backend) throw new RequestError(`Unknown backend: ${forced}`);
      const candidate = ranked.find((entry) => entry.id === forced);
      if (!candidate) {
        const why = excluded.find((entry) => entry.id === forced)?.reason ?? "Unavailable";
        throw new RequestError(`${backend.label} cannot take this prompt: ${why}`);
      }
      const { maxFallbacks, reserve } = this.deps.config.router;
      return {
        task,
        complexity,
        priority,
        backend: forced,
        label: backend.label,
        effort: chooseEffort(backend, complexity, priority, hints.effort) ?? null,
        reason: "You picked this model",
        decidedBy: "manual",
        private: isPrivate,
        privateReasons,
        // Your pick falls back only on a limit, to the ranked models; a rerun never does.
        fallbacks: prepared.alone
          ? []
          : fallbackOrder(ranked, forced, reserve).slice(0, maxFallbacks),
        candidates: ranked,
        excluded,
      };
    }

    // A task you didn't set is only a guess, so it alone never stops the prompt.
    const rankText = (guess: Task) =>
      this.rank(
        guess,
        modes,
        priority,
        complexity,
        isPrivate,
        inFolder,
        has,
        hints.effort,
        guessed,
      );
    const asText =
      !fixedTask && this.onlyMakesImages(ranked)
        ? firstRanked(classifyAsText(sizedText, modes), rankText)
        : null;
    let guessedAgain = "";
    if (asText && !ranked.length) {
      guessedAgain = `, since no backend is available for ${task}`;
      ({ task, ranked, excluded } = asText);
    }

    if (!ranked.length) {
      throw new RequestError(
        inFolder
          ? "No CLI backend (Claude Code, Copilot, Codex or Antigravity) is available to work in a folder"
          : isPrivate
            ? "No trusted backend is available for this private prompt"
            : `No backend is available for ${task}`,
      );
    }

    const { maxFallbacks, reserve } = this.deps.config.router;
    let chosen = ranked[0] as Candidate;
    let decidedBy = "heuristic";
    let reason = `Top score for ${task} at current quota${guessedAgain}`;

    if (carried) {
      const backend = this.byId.get(carried);
      const eligible = ranked.some((entry) => entry.id === carried);
      if (backend && eligible && !wouldWasteCredits(ranked, carried)) {
        return {
          task,
          complexity,
          priority,
          backend: carried,
          label: backend.label,
          effort: chooseEffort(backend, complexity, priority, hints.effort) ?? null,
          reason: "Carries on the earlier turns of this work",
          decidedBy: "carry-on",
          private: isPrivate,
          privateReasons,
          fallbacks: fallbackOrder(ranked, carried, reserve).slice(0, maxFallbacks),
          candidates: ranked,
          excluded,
        };
      }
      // Its backend is out, so the turn moves, still without the decision model's cost.
      const why = eligible
        ? "its plan is used up and it would spend credits"
        : (excluded.find((entry) => entry.id === carried)?.reason ?? "Unavailable");
      reason = `${backend?.label ?? carried} can't carry on (${why}); top score for ${task}`;
    }

    // Offered only image backends, the decision model couldn't say the prompt isn't for one.
    const offered = asText && task === "image-gen" ? [...ranked, ...asText.ranked] : ranked;
    if (offered.length > 1 && hints.useDecisionModel !== false && !carried) {
      const answer = await this.askDecisionModel(
        prepared.decisionInput,
        offered,
        priority,
        isPrivate,
        inFolder,
        signal,
        has,
        prepared.tag,
      );
      if (answer) {
        const { verdict, backend: decider } = answer;
        const nextTask = fixedTask ?? verdict.task;
        const next = this.rank(
          nextTask,
          modes,
          priority,
          verdict.complexity,
          isPrivate,
          inFolder,
          has,
          hints.effort,
          guessed,
        );
        if (next.ranked.length) {
          task = nextTask;
          complexity = verdict.complexity;
          ranked = next.ranked;
          excluded = next.excluded;
          chosen = ranked[0] as Candidate;
          // A large task needs more quota left than a small one, unless nothing has it.
          const size = taskSize(complexity, inFolder);
          const floor = quotaFloor(size, reserve);
          const { probabilities, confidence } = verdict;
          const blended = probabilities && confidence !== undefined;
          const pool = pickable(blended ? ranked.slice(0, DECISION_SHORTLIST) : ranked, floor);
          const pick = pool.find((entry) => entry.id === verdict.backend);
          // The decision model's full view, weighed against the scores by how sure it is.
          if (blended) chosen = blendPick(pool, probabilities, confidence);
          else if (pick) chosen = pick;
          const sure = `${Math.round((confidence ?? 0) * 100)}% confident`;
          const basis = blended
            ? whyBlended(chosen, ranked, pool, probabilities, task, decider.label)
            : `Top score for ${task}`;
          if (!pick) {
            const why = whyNotPickable(ranked, verdict.backend, size, floor);
            reason = `${basis}; ${decider.label} picked ${why}`;
          } else if (chosen === pick) {
            decidedBy = decider.id;
            reason = blended
              ? `Chosen by ${decider.label}, ${sure}`
              : verdict.reason || `Chosen by ${decider.label}`;
          } else {
            reason = `${basis}; ${decider.label} was only ${sure} in ${pick.label}`;
          }
        }
      }
    }

    const backend = this.byId.get(chosen.id) as RoutedBackend;
    return {
      task,
      complexity,
      priority,
      backend: chosen.id,
      label: chosen.label,
      effort: chooseEffort(backend, complexity, priority, hints.effort) ?? null,
      reason,
      decidedBy,
      private: isPrivate,
      privateReasons,
      fallbacks: fallbackOrder(ranked, chosen.id, reserve).slice(0, maxFallbacks),
      candidates: ranked,
      excluded,
    };
  }

  async route(request: RunRequest, signal: AbortSignal = new AbortController().signal) {
    return this.decide(await this.prepare(request, signal), signal);
  }

  /**
   * Why a backend runs at an effort, from the reason the run was given, saying so when the model
   * doesn't take the level asked for and runs at the nearest it does.
   */
  private effortReason(
    backend: RoutedBackend,
    hints: Prepared["hints"],
    effort: Effort | undefined,
  ): string | undefined {
    const reason = hints.effortReason?.trim();
    if (!reason) return undefined;
    const asked = hints.effort && hints.effort !== "auto" ? hints.effort : undefined;
    if (!asked || !effort || effort === asked) return reason;
    return `${reason}; ${effort} is the nearest level ${backend.label} takes`;
  }

  /**
   * Runs one backend, records the call, and reports failures instead of throwing them. If the
   * provider turns down the effort level, the call is retried once at the model's default, and if
   * it turns down the reply's schema, once without it.
   */
  private async call(backend: RoutedBackend, input: RoutedInput, emit: Emit): Promise<CallResult> {
    let result = await this.callOnce(backend, input, emit);
    const turnedDown = (setting: RegExp) =>
      result.failure !== null &&
      !result.hasOutput &&
      (result.failure.kind === "bad_request" || result.failure.kind === "unavailable") &&
      setting.test(result.failure.message);
    let request = input;
    // An {effort} slot is part of the model id, so there is no setting to drop.
    const hasEffort = input.effort !== undefined && !backend.model.includes(EFFORT_SLOT);
    if (hasEffort && turnedDown(EFFORT_REJECTED)) {
      request = { ...request, effort: undefined };
      result = await this.callOnce(backend, request, emit);
    }
    // The prompt asks for the same format, so it can do without the schema.
    const badRequest = result.failure?.kind === "bad_request" && !result.hasOutput;
    if (input.replySchema && (badRequest || turnedDown(SCHEMA_REJECTED))) {
      result = await this.callOnce(backend, { ...request, replySchema: undefined }, emit);
    }
    if (result.failure) this.applyCooldown(backend, result.failure);
    if (result.failure?.kind === "rate_limit") await this.confirmLimit(backend, result.failure);
    return result;
  }

  /**
   * Reads a Claude account's live usage again right after a limit error, so the live numbers
   * agree with the pause the error's text set. A read waits out the provider's 429 backoff. One
   * that shows the account's 5-hour or weekly limit used up pauses the account until it resets;
   * one that shows only the model family's limit used up leaves the family pause as it is.
   */
  private async confirmLimit(backend: RoutedBackend, failure: BackendError): Promise<void> {
    const account = this.account(backend);
    const live = this.deps.liveUsage;
    if (account.liveUsage?.source !== "claude" || !live) return;
    if (live.get(account.id).retryAt !== null) return;
    const asked = this.now();
    await live.refresh([account], true);
    const reading = live.get(account.id);
    if (!reading.limits || reading.checkedAt === null || reading.checkedAt < asked) return;
    const spent = reading.limits.filter(
      (limit) =>
        limit.model === undefined &&
        (limit.window === "5h" || limit.window === "week") &&
        limit.remaining <= 0,
    );
    if (!spent.length) return;
    const fallback = this.now() + this.rateLimitWait(backend, failure);
    const until = Math.max(...spent.map((limit) => limit.resetsAt ?? fallback));
    const reason =
      spent.length > 1
        ? "5-hour and weekly usage limits reached"
        : spent[0]?.window === "5h"
          ? "5-hour usage limit reached"
          : "Weekly usage limit reached";
    this.extendCooldown(account, until, reason);
  }

  /** Pauses an account after a failure, unless it's already paused for at least as long. */
  private extendCooldown(account: Account, until: number, reason: string): void {
    const current = this.deps.ledger.headroom(account, this.now()).cooldownUntil;
    if (current !== null && current >= until) return;
    this.deps.ledger.setCooldown(account.id, until, reason);
  }

  /** Pauses one model after a failure, unless it's already paused for at least as long. */
  private extendModelCooldown(backendId: string, until: number, reason: string): void {
    const current = this.deps.ledger.modelCooldown(backendId, this.now());
    if (current && current.until >= until) return;
    this.deps.ledger.setModelCooldown(backendId, until, reason);
  }

  /** How long a limit error pauses a backend when the provider doesn't say. */
  private rateLimitWait(backend: RoutedBackend, failure: BackendError): number {
    const isCli = Boolean(backend.command);
    return failure.retryAfterMs ?? (isCli ? CLI_RATE_LIMIT_COOLDOWN_MS : RATE_LIMIT_COOLDOWN_MS);
  }

  /**
   * Runs one call and records it. A call that failed is priced only from usage its provider
   * reported: where a billed one was cut off with nothing reported, the cost is left unknown.
   */
  private async callOnce(
    backend: RoutedBackend,
    input: RoutedInput,
    emit: Emit,
  ): Promise<CallResult> {
    const started = this.now();
    let outputText = "";
    let hasOutput = false;
    let reported: TokenUsage | null = null;
    let failure: BackendError | null = null;
    // Stopped before it was sent: it cost nothing, so it must not count as a cost unknown.
    if (input.signal.aborted) {
      const usage = { inputTokens: 0, outputTokens: 0 };
      failure = new BackendError("cancelled", "Request cancelled");
      return { failure, hasOutput, usage, usd: 0, latencyMs: 0, estimated: false };
    }
    try {
      const adapter = this.deps.adapters[backend.adapter];
      if (!adapter) throw new BackendError("unavailable", `No adapter named ${backend.adapter}`);
      for await (const event of adapter(backend, input)) {
        if (event.type === "usage") {
          reported = countsOf(event);
          continue;
        }
        // Progress, not output: an agent that fails after some steps can still fail over.
        if (event.type === "step" || event.type === "session") {
          emit(event);
          continue;
        }
        hasOutput = true;
        if (event.type === "text") outputText += event.text;
        emit(event);
      }
    } catch (error) {
      failure =
        error instanceof BackendError
          ? error
          : new BackendError("unavailable", error instanceof Error ? error.message : "Failed");
    }

    // A stopped call has used quota once it has output or its provider reported any usage.
    const counts = !failure || hasOutput || reported !== null;
    const billed = isBilled(backend, this.account(backend));
    const noUsage = !counts || (failure !== null && billed && reported === null);
    const inputChars = input.messages.reduce((sum, message) => sum + message.content.length, 0);
    const usage =
      reported ??
      (noUsage
        ? { inputTokens: 0, outputTokens: 0 }
        : { inputTokens: Math.ceil(inputChars / 4), outputTokens: estimateTokens(outputText) });
    const usd = callCost(backend, usage);
    const latencyMs = this.now() - started;
    this.deps.ledger.record({
      ts: this.now(),
      account: backend.account,
      backend: backend.id,
      task: input.task,
      status: failure ? (counts ? "partial" : failure.kind) : "ok",
      // The details a provider reported, such as cache reads; an estimate has none.
      ...reported,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      usd,
      weight: backend.requestWeight,
      latencyMs,
      estimated: reported === null,
      effort: callEffort(backend, input.effort),
      ...input.tag,
    });
    return { failure, hasOutput, usage, usd, latencyMs, estimated: reported === null };
  }

  private applyCooldown(backend: RoutedBackend, failure: BackendError): void {
    if (failure.kind === "rate_limit") {
      const until = this.now() + this.rateLimitWait(backend, failure);
      // A limit that names one model stops only that model, whatever the account's scope.
      const limitedModel = MODEL_LIMIT.exec(failure.message)?.[1];
      const family = limitedFamily(failure.message, backend.model);
      if (family) {
        // Claude keeps a weekly limit per model family, so the account's other models carry on.
        for (const other of this.byId.values()) {
          if (other.account === backend.account && familyCovers(family, other.model)) {
            this.extendModelCooldown(other.id, until, `Usage limit for ${family} reached`);
          }
        }
      } else if (limitedModel) {
        this.extendModelCooldown(backend.id, until, `Usage limit for ${limitedModel} reached`);
      } else if (this.account(backend).limitScope === "model") {
        // Some providers keep a quota per model, so their other models stay routable.
        this.extendModelCooldown(backend.id, until, "Provider limit reached");
      } else {
        this.extendCooldown(this.account(backend), until, "Provider limit reached");
      }
    } else if (failure.kind === "auth") {
      this.extendCooldown(this.account(backend), this.now() + AUTH_COOLDOWN_MS, AUTH_REASON);
    } else if (failure.kind === "unavailable" && MODEL_MISSING.test(failure.message)) {
      // Only this model is affected, so the rest of the account stays routable. A local server
      // has the model as soon as it's pulled, so it's tried again within a minute.
      this.modelBlocks.set(
        backend.id,
        isLocalBackend(backend)
          ? { until: this.now() + LOCAL_MODEL_RECHECK_MS, reason: missingLocalModel(backend) }
          : { until: this.now() + MODEL_BLOCK_MS, reason: "Model not available on this account" },
      );
    }
  }

  async *run(request: RunRequest, signal: AbortSignal): AsyncGenerator<RunEvent> {
    let prepared: Prepared;
    let decision: Decision;
    try {
      prepared = await this.prepare(request, signal);
      if (prepared.injected) yield { type: "injected", text: prepared.lastText };
      decision = await this.decide(prepared, signal);
    } catch (error) {
      if (signal.aborted) yield { type: "error", message: "Cancelled", kind: "cancelled" };
      else {
        const message = error instanceof Error ? error.message : "Routing failed";
        yield { type: "error", message };
      }
      return;
    }
    yield { type: "decision", decision };

    // A config reloaded mid-run must not pull a backend out from under this run.
    const byId = this.byId;
    // Every other candidate is a fallback, so a limit never stops the prompt while a backend is
    // left. A rerun runs alone, and a model you picked hands over only when it hits a limit.
    const { maxFallbacks, reserve } = this.deps.config.router;
    const manual = decision.decidedBy === "manual";
    const carried = decision.decidedBy === "carry-on";
    const order = prepared.alone
      ? [decision.backend]
      : [decision.backend, ...fallbackOrder(decision.candidates, decision.backend, reserve)];
    const failsOver: FailureKind[] = prepared.alone
      ? []
      : manual
        ? ["rate_limit"]
        : carried
          ? CARRY_ON_FAILS_OVER
          : prepared.folder
            ? AGENT_FAILS_OVER
            : FAILS_OVER;
    // Each CLI keeps its session for the thread's next turn; only its own backend carries one on.
    const thread = prepared.folder ? prepared.thread : undefined;
    let lastFailure: BackendError | null = null;
    const failures: { label: string; message: string }[] = [];
    let attempt = 0;
    let counted = 0;
    let messages = prepared.messages;

    for (const id of order) {
      if (signal.aborted) {
        yield { type: "error", message: "Cancelled", kind: "cancelled" };
        return;
      }
      const backend = byId.get(id) as RoutedBackend;
      // An earlier failure may have paused this account or model.
      if (attempt > 0 && (await this.isPaused(backend))) continue;
      attempt += 1;
      const effort = chooseEffort(
        backend,
        decision.complexity,
        decision.priority,
        prepared.hints.effort,
      );
      const effortReason = this.effortReason(backend, prepared.hints, effort);
      yield {
        type: "attempt",
        backend: id,
        label: backend.label,
        attempt,
        effort: effort ?? null,
        ...(effortReason && { effortReason }),
        startedAt: this.now(),
      };

      let steps = 0;
      const resume = thread?.backend === id ? thread.session : undefined;
      const input: RoutedInput = {
        messages,
        attachments: prepared.attachments,
        task: decision.task,
        complexity: decision.complexity,
        images: decision.task === "image-gen",
        effort,
        signal,
        folder: prepared.folder,
        unattended: prepared.unattended || undefined,
        // Agents only: a chat stays tool-free.
        mcpServers: prepared.folder ? this.deps.mcp?.agentServers() : undefined,
        // Not for a session you start: its CLI runs as it would by hand.
        cliSettings:
          prepared.folder && prepared.unattended
            ? unattendedSettings(prepared.checks, prepared.folder)
            : undefined,
        instructions: this.instructions || undefined,
        ...(prepared.replySchema && { replySchema: prepared.replySchema }),
        tag: prepared.tag,
        ...(thread ? { session: resume ? { id: resume } : {} } : {}),
      };
      const countStep = () => {
        steps += 1;
      };
      let result = yield* this.stream(backend, input, countStep);
      // The CLI may no longer have the session, such as one its own cleanup removed: rather than
      // lose the turn, it starts a fresh session here, told everything, as a new agent would be.
      if (
        resume &&
        result.failure?.kind === "unavailable" &&
        !result.hasOutput &&
        steps === 0 &&
        !signal.aborted
      ) {
        result = yield* this.stream(backend, { ...input, session: {} }, countStep);
      }
      if (!result.failure) {
        yield {
          type: "done",
          backend: id,
          label: backend.label,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          usd: result.usd,
          latencyMs: result.latencyMs,
          estimated: result.estimated,
        };
        return;
      }

      lastFailure = result.failure;
      failures.push({ label: backend.label, message: result.failure.message });
      // Never shop a refusal around other providers. A reply cut off by a limit is dropped and
      // answered again in full by the next model, never spliced with it; one cut off by anything
      // else stops, since that failure could repeat partway through the next reply too.
      const isLimit = result.failure.kind === "rate_limit";
      if ((result.hasOutput && !isLimit) || !failsOver.includes(result.failure.kind)) {
        yield { type: "error", message: result.failure.message, kind: result.failure.kind };
        return;
      }
      // A failure that paused its account or model, such as a limit, takes it out of routing, so
      // it costs nothing from the fallback budget. Other failures could repeat, so they count.
      if (!(await this.isPaused(backend))) counted += 1;
      if (counted > maxFallbacks) break;
      // The next agent may find this one's half-done changes in the folder.
      if (prepared.folder && steps > 0) messages = withHandoffNote(prepared.messages);
      yield {
        type: "fallback",
        from: id,
        reason: result.failure.message,
        ...(result.hasOutput && { restart: true }),
      };
    }

    yield {
      type: "error",
      message: lastFailure ? allFailedMessage(failures) : "No backend could take this prompt",
      kind: lastFailure?.kind,
    };
  }

  /** Runs one call, passing its events on as they come, and returns how it went. */
  private async *stream(
    backend: RoutedBackend,
    input: RoutedInput,
    onStep: () => void,
  ): AsyncGenerator<RunEvent, CallResult> {
    const queue: RunEvent[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    const pending = this.call(backend, input, (event) => {
      if (event.type === "step") onStep();
      queue.push(
        event.type === "session" ? { type: "session", backend: backend.id, id: event.id } : event,
      );
      wake?.();
    }).finally(() => {
      finished = true;
      wake?.();
    });

    while (!finished || queue.length) {
      const event = queue.shift();
      if (event) {
        yield event;
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = null;
    }
    return await pending;
  }

  /**
   * Deletes a CLI session a thread kept, once its work is over, so it doesn't stay in your own
   * resume lists. A backend no longer in the config is skipped. Never fails.
   */
  async forgetCliSession(backendId: string, id: string): Promise<void> {
    const backend = this.byId.get(backendId);
    if (!backend) return;
    const forget =
      this.deps.forgetSession ??
      ((routed: RoutedBackend, session: string) =>
        forgetCliSession(routed, session, { env: this.deps.env }));
    try {
      await forget(backend, id);
    } catch (error) {
      console.error(`Could not delete ${backend.label}'s session ${id}:`, error);
    }
  }

  /**
   * Whether one backend can take no prompt right now, checked between attempts of a run. A long
   * attempt can leave a reading too old only because nothing read usage meanwhile, so it's read
   * again before that counts.
   */
  private async isPaused(backend: RoutedBackend): Promise<boolean> {
    const account = this.account(backend);
    let usage = this.usage(account, this.now());
    if (usage.stop === "stale") {
      await this.deps.liveUsage?.refresh([account]);
      this.notePlans();
      usage = this.usage(account, this.now());
    }
    return this.blockedReason(backend, usage, this.lookup()) !== null;
  }

  setCooldown(accountId: string, minutes: number | null): void {
    if (!this.deps.config.accounts.has(accountId)) {
      throw new RequestError(`Unknown account: ${accountId}`);
    }
    if (minutes === null) {
      this.deps.ledger.clearCooldown(accountId);
      this.deps.ledger.clearModelCooldowns(
        this.all.filter((backend) => backend.account === accountId).map((backend) => backend.id),
      );
      return;
    }
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60 * 24 * 31) {
      throw new RequestError("minutes must be between 0 and 44640");
    }
    this.deps.ledger.setCooldown(accountId, this.now() + minutes * 60_000, "Paused by you");
  }

  /** Clears one backend's own pause. Its account's pause and its other models' pauses stay. */
  resumeBackend(backendId: string): void {
    if (!this.byId.has(backendId)) throw new RequestError(`Unknown backend: ${backendId}`);
    this.deps.ledger.clearModelCooldowns([backendId]);
  }
}
