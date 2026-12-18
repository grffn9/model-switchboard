import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RequestError } from "./engine.ts";
import type { Engine } from "./engine.ts";
import type { EnvFile } from "./env-file.ts";
import type { McpHub } from "./mcp.ts";
import { describeProviders, settableEnv } from "model-backends";
import type { LocalServers, Provider } from "model-backends";
import { MAX_INSTRUCTIONS } from "./settings.ts";
import type { SettingsStore } from "./settings.ts";
import type { Config, McpServerConfig } from "./types.ts";

type Env = Record<string, string | undefined>;

const SERVER_NAME = /^[A-Za-z0-9_-]{1,40}$/;
const NODE_SCRIPT = /\.(?:[cm]?js|[cm]?ts)$/i;
/** Entry files an MCP server folder usually has, when its package.json names none. */
const ENTRY_FILES = [
  "server.js",
  "index.js",
  "server.mjs",
  "index.mjs",
  "dist/index.js",
  "build/index.js",
  "server.ts",
  "index.ts",
  "server.py",
  "main.py",
];

function statOf(file: string) {
  try {
    return statSync(file);
  } catch {
    return null;
  }
}

/** Splits an argument string on spaces, keeping "quoted" or 'quoted' parts together. */
export function splitArgs(text: string): string[] {
  const args: string[] = [];
  for (const match of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    args.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return args;
}

function expandHome(location: string): string {
  if (location === "~" || /^~[\\/]/.test(location)) {
    return path.join(os.homedir(), location.slice(1));
  }
  return location;
}

/** The server script a folder holds: its package's bin or main, or a usual entry file. */
function folderEntry(folder: string): string {
  let pkg: { bin?: unknown; main?: unknown } = {};
  try {
    pkg = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as typeof pkg;
  } catch {
    // No package.json: look for a usual entry file instead.
  }
  const bin =
    typeof pkg.bin === "string"
      ? pkg.bin
      : pkg.bin && typeof pkg.bin === "object"
        ? Object.values(pkg.bin).find((value) => typeof value === "string")
        : undefined;
  const named = [bin, pkg.main].filter((entry): entry is string => typeof entry === "string");
  for (const entry of [...named, ...ENTRY_FILES]) {
    const file = path.join(folder, entry);
    if (statOf(file)?.isFile()) return file;
  }
  throw new RequestError(
    `No server script found in ${folder}. Enter the path of the file that starts the server.`,
  );
}

export interface McpServerInput {
  name: string;
  /** A server's script or folder, or a command such as npx. */
  location: string;
  /** Extra arguments, as typed. */
  args?: string;
}

/**
 * Turns where an MCP server is into how to start it. A folder runs the script its package names
 * (or a usual entry file), a .js or .ts file runs with Node, a .py file with Python, and
 * anything else, such as npx, runs as a command.
 */
export function mcpServerFromLocation(
  input: McpServerInput,
  platform: NodeJS.Platform = process.platform,
): McpServerConfig {
  const name = String(input.name ?? "").trim();
  if (!SERVER_NAME.test(name)) {
    throw new RequestError("A server name can use letters, numbers, - and _ only");
  }
  const raw = expandHome(String(input.location ?? "").trim());
  if (!raw) throw new RequestError("Enter the server's location");
  const extra = splitArgs(String(input.args ?? ""));

  const looksLikePath = path.isAbsolute(raw) || /[\\/]/.test(raw);
  let target = raw;
  if (looksLikePath) {
    target = path.resolve(raw);
    const stat = statOf(target);
    if (!stat) throw new RequestError(`File or folder not found: ${target}`);
    if (stat.isDirectory()) target = folderEntry(target);
  }
  if (NODE_SCRIPT.test(target)) return { name, command: "node", args: [target, ...extra] };
  if (/\.py$/i.test(target)) {
    return { name, command: platform === "win32" ? "python" : "python3", args: [target, ...extra] };
  }
  return { name, command: target, args: extra };
}

export interface McpServerView extends McpServerConfig {
  /** config: from config/switchboard.yaml, edited there. setup: added here, and removable. */
  source: "config" | "setup";
  connected: boolean;
  promptCount: number;
  error: string | null;
}

export interface SetupView {
  complete: boolean;
  instructions: string;
  /** Where keys are saved. */
  envFile: string;
  providers: Provider[];
  mcpServers: McpServerView[];
}

export interface SetupDeps {
  engine: Engine;
  mcp: McpHub;
  settings: SettingsStore;
  envFile: EnvFile;
  /** Reads the config again, so saved values expand into it. */
  loadConfig: () => Config | Promise<Config>;
  env: Env;
  hasCommand: (command: string) => boolean;
  platform: NodeJS.Platform;
  /** Shared with the engine, so setup and routing agree on which local servers run. */
  localServers?: LocalServers;
  /** Looks up PATH again, so a CLI installed since the dashboard started is found. */
  refreshPath?: () => Promise<void>;
}

/**
 * First-run setup, and the same screens later: link accounts by saving keys and sign-in folders
 * to .env, add MCP servers, and set the instructions every model gets. Each change applies at
 * once, without a restart.
 */
export class SetupService {
  private config: Config;
  /** Counts config reloads, so one that finishes after a newer one isn't applied over it. */
  private reloads = 0;
  private readonly deps: SetupDeps;

  constructor(config: Config, deps: SetupDeps) {
    this.config = config;
    this.deps = deps;
  }

  /** Every MCP server the hub should run: the config's, then the ones added here. */
  servers(): McpServerConfig[] {
    return [...this.config.mcpServers, ...this.deps.settings.get().mcpServers];
  }

  /** The setup screens' data, after looking again for local servers and newly installed CLIs. */
  async load(): Promise<SetupView> {
    // The engine asks the same servers, so they're asked once, and finds a model pulled since.
    await Promise.all([
      this.deps.localServers?.refresh(this.config.backends, true),
      this.deps.engine.recheckLocal(),
      this.deps.refreshPath?.(),
    ]);
    return this.view();
  }

  view(): SetupView {
    const settings = this.deps.settings.get();
    const status = new Map(this.deps.mcp.status().map((entry) => [entry.name, entry]));
    const entry = (server: McpServerConfig, source: McpServerView["source"]): McpServerView => {
      const live = status.get(server.name);
      return {
        name: server.name,
        command: server.command,
        args: server.args,
        source,
        connected: live?.connected ?? false,
        promptCount: live?.promptCount ?? 0,
        error: live?.error ?? null,
      };
    };
    const saved = this.deps.envFile.values();
    return {
      complete: settings.setupComplete,
      instructions: settings.instructions,
      envFile: this.deps.envFile.file,
      // Decision models only answer routing questions, so they are not counted as models.
      providers: describeProviders(
        {
          accounts: this.config.accounts,
          backends: this.config.backends.filter((backend) => backend.adapter !== "decisions"),
        },
        {
          env: this.deps.env,
          source: (name) => this.deps.envFile.source(name, saved),
          hasCommand: this.deps.hasCommand,
          serverReason: this.deps.localServers?.reason,
          platform: this.deps.platform,
        },
      ),
      mcpServers: [
        ...this.config.mcpServers.map((server) => entry(server, "config")),
        ...settings.mcpServers.map((server) => entry(server, "setup")),
      ],
    };
  }

  /** Saves a key or sign-in folder to .env, or clears it, and applies it straight away. */
  async setEnv(name: unknown, value: unknown): Promise<SetupView> {
    if (typeof name !== "string" || !settableEnv(this.config).has(name)) {
      throw new RequestError(`${String(name)} is not a key or sign-in folder in your config`);
    }
    if (typeof value !== "string") throw new RequestError("value must be text");
    try {
      this.deps.envFile.set(name, value);
    } catch (error) {
      throw new RequestError(error instanceof Error ? error.message : "Could not save");
    }
    // Values such as a sign-in folder expand into the config, so it is read again.
    const reload = ++this.reloads;
    const config = await this.deps.loadConfig();
    if (reload !== this.reloads) return this.view();
    this.config = config;
    this.deps.engine.setConfig(this.config);
    await this.deps.mcp.setServers(this.servers());
    return this.view();
  }

  async addMcpServer(input: McpServerInput): Promise<SetupView> {
    const server = mcpServerFromLocation(input, this.deps.platform);
    if (this.servers().some((existing) => existing.name === server.name)) {
      throw new RequestError(`A server named ${server.name} is already set up`);
    }
    const settings = this.deps.settings.get();
    this.deps.settings.update({ mcpServers: [...settings.mcpServers, server] });
    await this.deps.mcp.setServers(this.servers());
    return this.view();
  }

  async removeMcpServer(name: string): Promise<SetupView> {
    const settings = this.deps.settings.get();
    if (!settings.mcpServers.some((server) => server.name === name)) {
      const inConfig = this.config.mcpServers.some((server) => server.name === name);
      throw new RequestError(
        inConfig
          ? `${name} is set up in config/switchboard.yaml; remove it there`
          : `No MCP server named ${name}`,
      );
    }
    this.deps.settings.update({
      mcpServers: settings.mcpServers.filter((server) => server.name !== name),
    });
    await this.deps.mcp.setServers(this.servers());
    return this.view();
  }

  /** Saves the instructions and marks setup done, so later starts open the dashboard. */
  complete(instructions: unknown): SetupView {
    if (typeof instructions !== "string") throw new RequestError("instructions must be text");
    const text = instructions.trim();
    if (text.length > MAX_INSTRUCTIONS) {
      throw new RequestError(`Instructions can be at most ${MAX_INSTRUCTIONS} characters`);
    }
    this.deps.settings.update({ setupComplete: true, instructions: text });
    this.deps.engine.setInstructions(text);
    return this.view();
  }
}
