import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { mainCheckoutRoot } from "./checkout.ts";
import { EFFORT_SLOT } from "./effort.ts";
import { EFFORTS, TASKS } from "./types.ts";
import type {
  Account,
  AdapterName,
  Backend,
  Config,
  Effort,
  LimitRule,
  LiveUsageConfig,
  McpServerConfig,
  Task,
  WorkspacesConfig,
} from "./types.ts";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");

let mainCheckout: string | undefined;
/**
 * Where relative paths in the config resolve from: the main checkout, also when this runs from
 * a git worktree, so ".." is the folder your repos are in and not .claude/worktrees.
 */
export function checkoutRoot(): string {
  mainCheckout ??= mainCheckoutRoot(REPO_ROOT);
  return mainCheckout;
}

type Env = Record<string, string | undefined>;
type Raw = Record<string, unknown>;

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const ADAPTERS: AdapterName[] = [
  "copilot",
  "agy",
  "claude-cli",
  "codex",
  "openai",
  "gemini",
  "anthropic",
  "decisions",
];
/** Adapters that call an HTTP API with a key and a base URL. */
const HTTP_ADAPTERS = new Set<AdapterName>(["openai", "decisions"]);
const WINDOWS = ["minute", "hour", "5h", "day", "week", "month"];
const DEFAULT_COMMANDS: Partial<Record<AdapterName, string>> = {
  copilot: "copilot",
  agy: "agy",
  "claude-cli": "claude",
  codex: "codex",
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(`Invalid config: ${message}`);
    this.name = "ConfigError";
  }
}

function expand(value: unknown, env: Env): unknown {
  if (typeof value === "string") {
    return value.replace(
      VARIABLE,
      (_match, name: string, fallback?: string) => env[name] || fallback || "",
    );
  }
  if (Array.isArray(value)) return value.map((item) => expand(item, env));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, env)]));
  }
  return value;
}

function asRecord(value: unknown, where: string): Raw {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`${where} must be a mapping`);
  }
  return value as Raw;
}

function asList(value: unknown, where: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConfigError(`${where} must be a list`);
  return value;
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ConfigError(`${where} must be a non-empty string`);
  }
  return value;
}

function parseLimit(value: unknown, where: string): LimitRule {
  const raw = asRecord(value, where);
  if (!WINDOWS.includes(String(raw.window))) {
    throw new ConfigError(`${where}.window must be one of ${WINDOWS.join(", ")}`);
  }
  const rule: LimitRule = { window: raw.window as LimitRule["window"] };
  for (const metric of ["requests", "tokens", "usd"] as const) {
    if (raw[metric] === undefined) continue;
    const amount = Number(raw[metric]);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new ConfigError(`${where}.${metric} must be a positive number`);
    }
    rule[metric] = amount;
  }
  if (rule.requests === undefined && rule.tokens === undefined && rule.usd === undefined) {
    throw new ConfigError(`${where} needs requests, tokens or usd`);
  }
  return rule;
}

function parseLiveUsage(value: unknown, where: string): LiveUsageConfig | undefined {
  if (value === undefined) return undefined;
  const raw = asRecord(value, where);
  if (raw.source !== "copilot" && raw.source !== "claude" && raw.source !== "codex") {
    throw new ConfigError(`${where}.source must be copilot, claude or codex`);
  }
  // An empty folder, such as an unset ${VAR}, means the CLI's default sign-in.
  const configDir = raw.configDir === undefined ? "" : String(raw.configDir).trim();
  return configDir ? { source: raw.source, configDir } : { source: raw.source };
}

function parseAccounts(value: unknown): Map<string, Account> {
  const accounts = new Map<string, Account>();
  for (const [id, entry] of Object.entries(asRecord(value, "accounts"))) {
    const raw = asRecord(entry, `accounts.${id}`);
    const kind = String(raw.kind ?? "subscription");
    if (kind !== "subscription" && kind !== "api" && kind !== "free") {
      throw new ConfigError(`accounts.${id}.kind must be subscription, api or free`);
    }
    const limitScope = String(raw.limitScope ?? "account");
    if (limitScope !== "account" && limitScope !== "model") {
      throw new ConfigError(`accounts.${id}.limitScope must be account or model`);
    }
    const account: Account = {
      id,
      label: text(raw.label ?? id, `accounts.${id}.label`),
      kind,
      limits: asList(raw.limits, `accounts.${id}.limits`).map((limit, index) =>
        parseLimit(limit, `accounts.${id}.limits[${index}]`),
      ),
      limitScope,
    };
    const liveUsage = parseLiveUsage(raw.liveUsage, `accounts.${id}.liveUsage`);
    if (liveUsage) account.liveUsage = liveUsage;
    accounts.set(id, account);
  }
  return accounts;
}

function parseSkills(value: unknown, where: string): Partial<Record<Task, number>> {
  const skills: Partial<Record<Task, number>> = {};
  for (const [task, score] of Object.entries(asRecord(value, where))) {
    if (!TASKS.includes(task as Task)) throw new ConfigError(`${where} has unknown task ${task}`);
    const number = Number(score);
    if (!Number.isFinite(number) || number < 0 || number > 10) {
      throw new ConfigError(`${where}.${task} must be between 0 and 10`);
    }
    skills[task as Task] = number;
  }
  return skills;
}

function parseEfforts(value: unknown, where: string): Effort[] {
  const levels = asList(value, where).map(String);
  for (const level of levels) {
    if (!EFFORTS.includes(level as Effort)) {
      throw new ConfigError(`${where} has unknown level ${level}; use ${EFFORTS.join(", ")}`);
    }
  }
  return EFFORTS.filter((level) => levels.includes(level));
}

function parseBackend(value: unknown, index: number, accounts: Map<string, Account>): Backend {
  const raw = asRecord(value, `backends[${index}]`);
  const id = text(raw.id, `backends[${index}].id`);
  const where = `backend ${id}`;
  const account = text(raw.account, `${where}.account`);
  if (!accounts.has(account)) throw new ConfigError(`${where} uses unknown account ${account}`);
  const adapter = raw.adapter as AdapterName;
  if (!ADAPTERS.includes(adapter)) {
    throw new ConfigError(`${where}.adapter must be one of ${ADAPTERS.join(", ")}`);
  }
  const apiKeyEnv = raw.apiKeyEnv === undefined ? undefined : text(raw.apiKeyEnv, where);
  if ((HTTP_ADAPTERS.has(adapter) || adapter === "gemini") && !apiKeyEnv) {
    throw new ConfigError(`${where} needs apiKeyEnv`);
  }
  if (HTTP_ADAPTERS.has(adapter) && !raw.baseUrl) throw new ConfigError(`${where} needs baseUrl`);
  if (raw.extraBody !== undefined && !HTTP_ADAPTERS.has(adapter)) {
    throw new ConfigError(`${where}.extraBody only works with the openai and decisions adapters`);
  }
  // A decision model only answers routing questions, so it must never be routed a prompt.
  if (adapter === "decisions" && raw.skills && Object.keys(asRecord(raw.skills, where)).length) {
    throw new ConfigError(`${where} is a decision model, so its skills must be empty`);
  }
  const requiresEnv = asList(raw.requiresEnv, `${where}.requiresEnv`).map(String);
  // Claude API backends can run on an `ant auth login` sign-in instead, checked at availability.
  if (apiKeyEnv && adapter !== "anthropic" && !requiresEnv.includes(apiKeyEnv)) {
    requiresEnv.push(apiKeyEnv);
  }
  const price = raw.price === undefined ? {} : asRecord(raw.price, `${where}.price`);
  const trust = raw.trust ?? "high";
  if (trust !== "high" && trust !== "low") throw new ConfigError(`${where}.trust must be high/low`);
  // A model may be empty until its requiresEnv variable is set.
  const model = String(raw.model ?? "");
  const efforts = parseEfforts(raw.efforts, `${where}.efforts`);
  if (model.includes(EFFORT_SLOT) && !efforts.length) {
    throw new ConfigError(`${where}.model with ${EFFORT_SLOT} needs efforts`);
  }

  return {
    id,
    label: text(raw.label ?? id, `${where}.label`),
    account,
    adapter,
    model,
    efforts,
    trust,
    skills: parseSkills(raw.skills, `${where}.skills`),
    speed: Number(raw.speed ?? 5),
    bias: Number(raw.bias ?? 0),
    requestWeight: Number(raw.requestWeight ?? 1),
    price: { input: Number(price.input ?? 0), output: Number(price.output ?? 0) },
    requiresEnv,
    env: Object.fromEntries(
      Object.entries(raw.env === undefined ? {} : asRecord(raw.env, `${where}.env`)).map(
        ([key, envValue]) => [key, String(envValue)],
      ),
    ),
    command: raw.command === undefined ? DEFAULT_COMMANDS[adapter] : String(raw.command),
    baseUrl: raw.baseUrl === undefined ? undefined : String(raw.baseUrl).replace(/\/+$/, ""),
    apiKeyEnv,
    extraBody:
      raw.extraBody === undefined ? undefined : asRecord(raw.extraBody, `${where}.extraBody`),
  };
}

function parseMcpServer(value: unknown, index: number): McpServerConfig {
  const raw = asRecord(value, `mcpServers[${index}]`);
  return {
    name: text(raw.name, `mcpServers[${index}].name`),
    command: text(raw.command, `mcpServers[${index}].command`),
    args: asList(raw.args, `mcpServers[${index}].args`).map(String),
    env:
      raw.env === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(asRecord(raw.env, `mcpServers[${index}].env`)).map(([k, v]) => [
              k,
              String(v),
            ]),
          ),
  };
}

/** `base` is where relative paths resolve from. */
export function parseConfig(
  source: string,
  env: Env = process.env,
  base: string = checkoutRoot(),
): Config {
  // Merge keys (<<: *anchor) let backends share fields written once. The alias cap stays as a
  // guard against runaway expansion, raised so a config with every model fits under it.
  const root = asRecord(expand(parse(source, { merge: true, maxAliasCount: 1000 }), env), "config");
  const accounts = parseAccounts(root.accounts);
  const backends = asList(root.backends, "backends").map((entry, index) =>
    parseBackend(entry, index, accounts),
  );
  if (!backends.length) throw new ConfigError("at least one backend is required");

  const ids = new Set<string>();
  for (const backend of backends) {
    if (ids.has(backend.id)) throw new ConfigError(`duplicate backend id ${backend.id}`);
    ids.add(backend.id);
  }

  const router = root.router === undefined ? {} : asRecord(root.router, "router");
  const decisionBackends = asList(router.decisionBackends, "router.decisionBackends").map(String);
  for (const id of decisionBackends) {
    if (!ids.has(id)) throw new ConfigError(`router.decisionBackends has unknown backend ${id}`);
  }

  return {
    router: {
      decisionBackends,
      decisionTimeoutMs: Number(router.decisionTimeoutMs ?? 30_000),
      reserve: Number(router.reserve ?? 0.05),
      maxFallbacks: Number(router.maxFallbacks ?? 3),
    },
    accounts,
    backends,
    mcpServers: asList(root.mcpServers, "mcpServers").map(parseMcpServer),
    workspaces: parseWorkspaces(root.workspaces, base),
  };
}

/** A root folder: ~ is your home folder, and a relative path resolves from `base`. */
function resolveRoot(root: string, base: string): string {
  if (root === "~" || /^~[\\/]/.test(root)) return path.join(os.homedir(), root.slice(1));
  return path.resolve(base, root);
}

function parseWorkspaces(value: unknown, base: string): WorkspacesConfig {
  const raw = value === undefined ? {} : asRecord(value, "workspaces");
  // By default, the folder the main checkout sits in, where sibling repos usually are.
  const roots = raw.roots === undefined ? [".."] : asList(raw.roots, "workspaces.roots");
  return { roots: roots.map((root) => resolveRoot(text(root, "workspaces.roots[]"), base)) };
}

export function loadConfig(env: Env = process.env): Config {
  const file = path.resolve(REPO_ROOT, env.SWITCHBOARD_CONFIG || "config/switchboard.yaml");
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    throw new ConfigError(`cannot read ${file}`);
  }
  return parseConfig(source, env);
}
