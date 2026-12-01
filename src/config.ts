import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigError, parseConnections } from "model-backends";
import { APP_ADAPTERS } from "./adapters/index.ts";
import { mainCheckoutRoot } from "./checkout.ts";
import { TASKS } from "./types.ts";
import type { Backend } from "model-backends";
import type { Config, McpServerConfig, RoutedBackend, Task, WorkspacesConfig } from "./types.ts";

export { ConfigError };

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
    const number = Number(score);
    if (!Number.isFinite(number) || number < 0 || number > 10) {
      throw new ConfigError(`${where}.${task} must be between 0 and 10`);
    }
    skills[task as Task] = number;
  }
  return skills;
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
    speed: Number(extras.speed ?? 5),
    bias: Number(extras.bias ?? 0),
    requestWeight: Number(extras.requestWeight ?? 1),
    ...(extras.benchmarkModel !== undefined && {
      benchmarkModel: text(extras.benchmarkModel, `${where}.benchmarkModel`),
    }),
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
      decisionTimeoutMs: Number(router.decisionTimeoutMs ?? 30_000),
      reserve: Number(router.reserve ?? 0.05),
      maxFallbacks: Number(router.maxFallbacks ?? 3),
    },
    accounts,
    backends: backends.map((backend) => routed(backend, extras.get(backend.id) ?? {})),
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
