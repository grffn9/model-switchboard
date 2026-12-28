import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigError, parseConnections } from "model-backends";
import { parse, stringify } from "yaml";
import { APP_ADAPTERS } from "./adapters/index.ts";
import { lockedEntry, MAX_PER_DAY, sameFolder } from "./autopilot.ts";
import { findMainCheckoutRoot, mainCheckoutRoot } from "./checkout.ts";
import { CREDIT_SOURCES } from "./credits.ts";
import { INSTALL_ROOT } from "./installed/root.ts";
import { TASKS } from "./types.ts";
import type { Account, Backend } from "model-backends";
import type {
  AppsConfig,
  AutopilotConfig,
  Config,
  LongContextPrice,
  McpServerConfig,
  RoutedBackend,
  Task,
  WorkspacesConfig,
} from "./types.ts";

export { ConfigError };

/** The app's own files. An update of an installed copy replaces them. */
export const REPO_ROOT = path.resolve(import.meta.dirname, "..");
/** Where .env and data/ are: the checkout, or the folder an installed copy never replaces. */
export const USER_ROOT = INSTALL_ROOT ? path.join(INSTALL_ROOT, "user") : REPO_ROOT;

/** The usage database: calls, caps and pauses. */
export function usageDbPath(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(USER_ROOT, env.SWITCHBOARD_DB || "data/usage.sqlite");
}

/**
 * `find`, asked once it has an answer. A lookup that throws isn't kept, so the next call asks
 * again rather than failing for good.
 */
export function onceFound(find: () => string): () => string {
  let found: string | undefined;
  return () => (found ??= find());
}

/**
 * Where relative paths in the config resolve from: the main checkout, also when this runs from
 * a git worktree, so ".." is the folder your repos are in and not .claude/worktrees. An installed
 * copy has no checkout, so they resolve from your own folder there. Worked out at startup, when
 * the config is first read, so a request never waits on git for it.
 */
export const checkoutRoot = onceFound(() =>
  INSTALL_ROOT ? USER_ROOT : mainCheckoutRoot(REPO_ROOT),
);

type Env = Record<string, string | undefined>;
type Raw = Record<string, unknown>;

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

function parseSkills(value: unknown, where: string): Partial<Record<Task, number>> {
  const skills: Partial<Record<Task, number>> = {};
  for (const [task, score] of Object.entries(asRecord(value, where))) {
    if (!TASKS.includes(task as Task)) throw new ConfigError(`${where} has unknown task ${task}`);
    const number = numeric(score);
    // Blank is the same as left out: the backend can't do that task.
    if (number === undefined) continue;
    if (!Number.isFinite(number) || number < 0 || number > 10) {
      throw new ConfigError(`${where}.${task} must be a number from 0 to 10`);
    }
    skills[task as Task] = number;
  }
  return skills;
}

function parseRate(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`${where} must be a price of 0 or more`);
  }
  return value;
}

/**
 * Every field but cachedInput and cacheWrite is required, since a missing rate would silently cost
 * long requests at $0. Without those two, that input costs the same as the rest.
 */
function parseLongContextPrice(value: unknown, where: string): LongContextPrice {
  const { above, input, cachedInput, cacheWrite, output } = asRecord(value, where);
  if (typeof above !== "number" || !Number.isInteger(above) || above <= 0) {
    throw new ConfigError(`${where}.above must be a whole number of tokens above 0`);
  }
  return {
    above,
    input: parseRate(input, `${where}.input`),
    ...(cachedInput !== undefined && {
      cachedInput: parseRate(cachedInput, `${where}.cachedInput`),
    }),
    ...(cacheWrite !== undefined && {
      cacheWrite: parseRate(cacheWrite, `${where}.cacheWrite`),
    }),
    output: parseRate(output, `${where}.output`),
  };
}

/** Adds the router's scores, which model-backends leaves in each backend's extras. */
function routed(backend: Backend, extras: Raw): RoutedBackend {
  const where = `backend ${backend.id}`;
  // A decision model only answers routing questions, so it must never be routed a prompt.
  if (
    backend.adapter === "decisions" &&
    extras.skills &&
    Object.keys(asRecord(extras.skills, where)).length
  ) {
    throw new ConfigError(`${where} is a decision model, so its skills must be empty`);
  }
  const trust = extras.trust ?? "high";
  if (trust !== "high" && trust !== "low") throw new ConfigError(`${where}.trust must be high/low`);
  return {
    ...backend,
    trust,
    skills: parseSkills(extras.skills, `${where}.skills`),
    speed: amount(extras.speed, `${where}.speed`, 5, 0, 10),
    bias: amount(extras.bias, `${where}.bias`, 0),
    requestWeight: amount(extras.requestWeight, `${where}.requestWeight`, 1, 0),
    ...(extras.cachedInputPrice !== undefined && {
      cachedInputPrice: parseRate(extras.cachedInputPrice, `${where}.cachedInputPrice`),
    }),
    ...(extras.cacheWritePrice !== undefined && {
      cacheWritePrice: parseRate(extras.cacheWritePrice, `${where}.cacheWritePrice`),
    }),
    ...(extras.longContextPrice !== undefined && {
      longContextPrice: parseLongContextPrice(extras.longContextPrice, `${where}.longContextPrice`),
    }),
    ...(extras.benchmarkModel !== undefined && {
      benchmarkModel: text(extras.benchmarkModel, `${where}.benchmarkModel`),
    }),
  };
}

/**
 * The accounts that may spend their provider's credit balance once their plan is used up. Read
 * from the file itself, since model-backends leaves fields it doesn't know out of an account.
 * Only a plain `true` counts, since this spends money.
 */
function parseCreditAccounts(root: Raw, accounts: Map<string, Account>): Set<string> {
  const raw = asRecord(root.accounts, "accounts");
  const spenders = new Set<string>();
  for (const { id, liveUsage } of accounts.values()) {
    if (!liveUsage) continue;
    const where = `accounts.${id}.liveUsage`;
    const { spendCredits } = asRecord(asRecord(raw[id], `accounts.${id}`).liveUsage, where);
    if (spendCredits === undefined) continue;
    if (typeof spendCredits !== "boolean") {
      throw new ConfigError(`${where}.spendCredits must be true or false`);
    }
    if (!CREDIT_SOURCES.includes(liveUsage.source)) {
      throw new ConfigError(
        `${where}.spendCredits only works with source ${CREDIT_SOURCES.join(" or ")}: ${liveUsage.source} has no credit balance to spend`,
      );
    }
    if (spendCredits) spenders.add(id);
  }
  return spenders;
}

function parseMcpServer(value: unknown, index: number, base: string): McpServerConfig {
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
    ...(raw.cwd !== undefined && {
      cwd: resolveRoot(text(raw.cwd, `mcpServers[${index}].cwd`), base),
    }),
  };
}

/** `base` is where relative paths resolve from. */
export function parseConfig(
  source: string,
  env: Env = process.env,
  base: string = checkoutRoot(),
): Config {
  const config = parseWithoutGit(source, env, base);
  config.autopilot.repos.forEach((repo, index) => {
    if (repo.autoMerge && sameFolder(mainCheckoutRoot(repo.folder), base)) ownRepoMerge(index);
  });
  return config;
}

/** parseConfig, without blocking anything else while git looks at the repos. */
export async function parseConfigAsync(
  source: string,
  env: Env = process.env,
  base: string = checkoutRoot(),
): Promise<Config> {
  const config = parseWithoutGit(source, env, base);
  const roots = await Promise.all(
    config.autopilot.repos.map((repo) =>
      repo.autoMerge ? findMainCheckoutRoot(repo.folder) : undefined,
    ),
  );
  roots.forEach((root, index) => {
    if (root !== undefined && sameFolder(root, base)) ownRepoMerge(index);
  });
  return config;
}

/**
 * A merge in Model Switchboard's own repo could change the rules autopilot runs by, so it always
 * waits for you. A worktree of it counts as it, since it shares its history.
 */
function ownRepoMerge(index: number): never {
  throw new ConfigError(
    `autopilot.repos[${index}].autoMerge can't be on for Model Switchboard's own repo`,
  );
}

function parseWithoutGit(source: string, env: Env, base: string): Config {
  const { accounts, backends, extras, root } = parseConnections(source, env, {
    adapters: APP_ADAPTERS,
    httpAdapters: APP_ADAPTERS,
  });
  const ids = new Set(backends.map((backend) => backend.id));

  const router = root.router === undefined ? {} : asRecord(root.router, "router");
  const decisionBackends = asList(router.decisionBackends, "router.decisionBackends").map(String);
  for (const id of decisionBackends) {
    if (!ids.has(id)) throw new ConfigError(`router.decisionBackends has unknown backend ${id}`);
  }

  return {
    router: {
      decisionBackends,
      decisionTimeoutMs: count(
        router.decisionTimeoutMs,
        "router.decisionTimeoutMs",
        30_000,
        1,
        MAX_TIMER_MS,
      ),
      reserve: amount(router.reserve, "router.reserve", 0.05, 0, 1),
      maxFallbacks: count(router.maxFallbacks, "router.maxFallbacks", 3, 0),
    },
    accounts,
    creditAccounts: parseCreditAccounts(root, accounts),
    backends: backends.map((backend) => routed(backend, extras.get(backend.id) ?? {})),
    mcpServers: asList(root.mcpServers, "mcpServers").map((server, index) =>
      parseMcpServer(server, index, base),
    ),
    workspaces: parseWorkspaces(root.workspaces, base),
    autopilot: parseAutopilot(root.autopilot, base),
    apps: parseApps(root.apps, base),
  };
}
/** A folder: ~ is your home folder, and a relative path resolves from `base`. */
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

/** The longest a timer can wait. Node fires one set for longer after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A number, quoted or not, or undefined when the config leaves it out or blank. Anything else is
 * NaN, since Number() alone reads true as 1 and "" as 0.
 */
function numeric(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim()) return Number(value);
  return typeof value === "number" ? value : NaN;
}

/** The range an error message asks for. */
function range(min: number, max: number): string {
  if (max !== Infinity) return ` from ${min} to ${max}`;
  return min === -Infinity ? "" : ` of ${min} or more`;
}

/** A finite number from `min` to `max`, or `fallback` when the config leaves it out or blank. */
function amount(
  value: unknown,
  where: string,
  fallback: number,
  min = -Infinity,
  max = Infinity,
): number {
  const number = numeric(value) ?? fallback;
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new ConfigError(`${where} must be a number${range(min, max)}`);
  }
  return number;
}

/** A whole number from `min` to `max`, or `fallback` when the config leaves it out or blank. */
function count(
  value: unknown,
  where: string,
  fallback: number,
  min: number,
  max = Infinity,
): number {
  const number = numeric(value) ?? fallback;
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new ConfigError(`${where} must be a whole number${range(min, max)}`);
  }
  return number;
}

function parseAutopilot(value: unknown, base: string): AutopilotConfig {
  const raw = value === undefined ? {} : asRecord(value, "autopilot");
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new ConfigError("autopilot.enabled must be true or false");
  }
  const repos = asList(raw.repos, "autopilot.repos").map((entry, index) => {
    const where = `autopilot.repos[${index}]`;
    const repo = asRecord(entry, where);
    if (repo.autoMerge !== undefined && typeof repo.autoMerge !== "boolean") {
      throw new ConfigError(`${where}.autoMerge must be true or false`);
    }
    return {
      folder: resolveRoot(text(repo.folder, `${where}.folder`), base),
      checks: asList(repo.checks, `${where}.checks`).map((check) =>
        text(check, `${where}.checks[]`),
      ),
      locked: asList(repo.locked, `${where}.locked`).map((entry) => {
        const locked = lockedEntry(text(entry, `${where}.locked[]`));
        if (!locked) {
          throw new ConfigError(
            `${where}.locked has ${JSON.stringify(entry)}: give a file or folder inside the repo, with no wildcards`,
          );
        }
        return locked;
      }),
      autoMerge: repo.autoMerge === true,
    };
  });
  const folders = repos.map((repo) => repo.folder);
  if (new Set(folders).size !== folders.length) {
    throw new ConfigError("autopilot.repos lists the same folder twice");
  }
  return {
    enabled: raw.enabled === true,
    repos,
    pollMs: count(raw.pollMinutes, "autopilot.pollMinutes", 5, 1, 1440) * 60_000,
    maxRunning: count(raw.maxRunning, "autopilot.maxRunning", 1, 1, 10),
    maxPerDay: count(raw.maxPerDay, "autopilot.maxPerDay", 5, 1, MAX_PER_DAY),
    fixRounds: count(raw.fixRounds, "autopilot.fixRounds", 2, 0, 5),
    labelers: asList(raw.labelers, "autopilot.labelers").map((login) =>
      text(login, "autopilot.labelers[]").trim(),
    ),
    askMinutes: count(raw.askMinutes, "autopilot.askMinutes", 3, 1, 30),
  };
}

function parseApps(value: unknown, base: string): AppsConfig {
  const raw = value === undefined ? {} : asRecord(value, "apps");
  if (raw.private !== undefined && typeof raw.private !== "boolean") {
    throw new ConfigError("apps.private must be true or false");
  }
  // By default, beside this repo, where your other repos usually are.
  const folder = resolveRoot(
    raw.folder === undefined ? ".." : text(raw.folder, "apps.folder"),
    base,
  );
  return {
    folder,
    private: raw.private !== false,
    maxGoals: count(raw.maxGoals, "apps.maxGoals", 40, 1, 500),
    goalTries: count(raw.goalTries, "apps.goalTries", 3, 1, 10),
    planAhead: count(raw.planAhead, "apps.planAhead", 3, 0, 20),
  };
}

/**
 * Reads a config file. One with `extends: <name>` starts from config/<name>.yaml in this app and
 * replaces the sections it has itself, except that each account it lists only changes the fields
 * it gives. So a config of your own keeps getting new models from updates.
 */
export function readConfigSource(file: string, seen: string[] = []): string {
  let source: string;
  try {
    // Without the byte order mark some Windows editors put first.
    source = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    throw new ConfigError(`cannot read ${file}`);
  }
  // The merge keys and aliases model-backends allows, which the shipped config uses.
  const read = (yaml: string) =>
    asRecord(parse(yaml, { merge: true, maxAliasCount: 1000 }) ?? {}, "config");
  if (!/^(["']?)extends\1\s*:/m.test(source)) return source;
  const { extends: name, ...own } = read(source);
  if (typeof name !== "string" || !/^[\w-]+$/.test(name)) {
    throw new ConfigError(`extends in ${file} must name a file in config/, such as starter`);
  }
  const parent = path.join(REPO_ROOT, "config", `${name}.yaml`);
  if (seen.includes(parent)) throw new ConfigError(`${file} extends itself`);
  const base = read(readConfigSource(parent, [...seen, parent]));
  const merged: Raw = { ...base, ...own };
  if (own.accounts !== undefined) {
    const accounts = { ...asRecord(base.accounts ?? {}, "accounts") };
    for (const [id, fields] of Object.entries(asRecord(own.accounts, "accounts"))) {
      accounts[id] = {
        ...asRecord(accounts[id] ?? {}, `accounts.${id}`),
        ...asRecord(fields, `accounts.${id}`),
      };
    }
    merged.accounts = accounts;
  }
  return stringify(merged, { aliasDuplicateObjects: false });
}

function configFile(env: Env): string {
  return env.SWITCHBOARD_CONFIG
    ? path.resolve(USER_ROOT, env.SWITCHBOARD_CONFIG)
    : path.join(REPO_ROOT, "config", INSTALL_ROOT ? "starter.yaml" : "switchboard.yaml");
}

export function loadConfig(env: Env = process.env): Config {
  return parseConfig(readConfigSource(configFile(env)), env);
}

/** loadConfig for a request, which mustn't hold up the others while git answers. */
export function loadConfigAsync(env: Env = process.env): Promise<Config> {
  return parseConfigAsync(readConfigSource(configFile(env)), env);
}
