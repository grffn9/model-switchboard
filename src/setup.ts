import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RequestError } from "./engine.ts";
import type { Engine } from "./engine.ts";
import type { EnvFile, ShellWins } from "./env-file.ts";
import { launchKey } from "./found-servers.ts";
import type { FoundServer } from "./found-servers.ts";
import type { McpHub } from "./mcp.ts";
import { shownArgs, shownCommand } from "./mcp-secrets.ts";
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

/** A quoted part, at the place a search starts from. */
const QUOTED = /"([^"]*)"|'([^']*)'/y;

/**
 * Splits an argument string on spaces, keeping "quoted" or 'quoted' parts together without their
 * quotes. A part is quoted only at the start of an argument, after an = as in --root="C:\My Files",
 * or straight after another quoted part. Any other quote is kept, as in it's or {"a":1}, and so is
 * every backslash. `commandLine` in public/setup.js writes arguments that this reads back.
 */
export function splitArgs(text: string): string[] {
  const args: string[] = [];
  let arg: string | null = null;
  let canQuote = true;
  // Quotes after a bracket or a kept quote belong to a value such as JSON.
  let literal = false;
  let at = 0;
  while (at < text.length) {
    QUOTED.lastIndex = at;
    const quoted = canQuote ? QUOTED.exec(text) : null;
    if (quoted) {
      arg = (arg ?? "") + (quoted[1] ?? quoted[2] ?? "");
      at = QUOTED.lastIndex;
      continue;
    }
    const char = text.charAt(at++);
    if (/\s/.test(char)) {
      if (arg !== null) args.push(arg);
      arg = null;
      canQuote = true;
      literal = false;
    } else {
      arg = (arg ?? "") + char;
      literal ||= /["'[\]{}()]/.test(char);
      canQuote = char === "=" && !literal;
    }
  }
  if (arg !== null) args.push(arg);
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
  /** Environment variables, as a list of `{ name, value }` from the page. */
  env?: unknown;
}

/** The form's variables, its empty rows left out. Errors never repeat a value. */
function envFromPairs(pairs: unknown): Record<string, string> {
  if (pairs === undefined || pairs === null) return {};
  if (!Array.isArray(pairs)) throw new RequestError("env must be a list of names and values");
  const env = new Map<string, string>();
  for (const pair of pairs as { name?: unknown; value?: unknown }[]) {
    if (typeof pair?.name !== "string" || typeof pair.value !== "string") {
      throw new RequestError("Each environment variable needs a name and a value, as text");
    }
    const name = pair.name.trim();
    const value = pair.value.trim();
    if (!name && !value) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new RequestError(
        "An environment variable's name can use letters, numbers and _ only, and can't start with a number",
      );
    }
    if (!value) throw new RequestError("Enter a value for each environment variable");
    if (value.includes("\0")) throw new RequestError("A value can't hold a null character");
    if (env.has(name)) throw new RequestError("Each environment variable can be given once");
    env.set(name, value);
  }
  return Object.fromEntries(env);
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
  const vars = envFromPairs(input.env);
  const env = Object.keys(vars).length ? { env: vars } : {};

  const looksLikePath = path.isAbsolute(raw) || /[\\/]/.test(raw);
  let target = raw;
  if (looksLikePath) {
    target = path.resolve(raw);
    const stat = statOf(target);
    if (!stat) throw new RequestError(`File or folder not found: ${target}`);
    if (stat.isDirectory()) target = folderEntry(target);
  }
  if (NODE_SCRIPT.test(target)) return { name, command: "node", args: [target, ...extra], ...env };
  if (/\.py$/i.test(target)) {
    const command = platform === "win32" ? "python" : "python3";
    return { name, command, args: [target, ...extra], ...env };
  }
  return { name, command: target, args: extra, ...env };
}

/** How a server starts, as the page may show it: variables by name only, likely tokens hidden. */
interface ShownServer {
  name: string;
  command: string;
  args: string[];
  envNames: string[];
}

const shown = (server: McpServerConfig): ShownServer => ({
  name: server.name,
  command: shownCommand(server),
  args: shownArgs(server),
  envNames: Object.keys(server.env ?? {}),
});

/** A server another app has set up, which you can add here by its id. */
export interface FoundServerView
  extends ShownServer, Pick<FoundServer, "id" | "from" | "blocked"> {}

export interface McpServerView extends ShownServer {
  /** config: from config/switchboard.yaml, edited there. setup: added here, and removable. */
  source: "config" | "setup";
  connected: boolean;
  /** Its first connection has no result yet. */
  connecting: boolean;
  promptCount: number;
  error: string | null;
}

export interface SetupView {
  complete: boolean;
  instructions: string;
  /** Where keys are saved. */
  envFile: string;
  /** Keys and folders the shell also sets, by name, and when its value is used over .env's. */
  shellWins: Record<string, ShellWins>;
  providers: Provider[];
  mcpServers: McpServerView[];
  foundServers: FoundServerView[];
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
  /** Reads the MCP servers other apps have set up, given the folders your projects are in. */
  findServers?: (roots: string[]) => Promise<FoundServer[]>;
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
  /** Keys and sign-in folders saved since a config was last applied. */
  private readonly savedEnv = new Set<string>();
  /** Other apps' servers, as last read. They hold tokens, so only view() describes them. */
  private found: FoundServer[] = [];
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
      this.lookForServers(),
    ]);
    return this.view();
  }

  private async lookForServers(): Promise<void> {
    this.found = (await this.deps.findServers?.(this.config.workspaces.roots)) ?? [];
  }

  /** Found servers not set up here yet, by name or by what they run. */
  private notSetUp(): FoundServer[] {
    const servers = this.servers();
    const names = new Set(servers.map((server) => server.name.toLowerCase()));
    const launches = new Set(servers.map(launchKey));
    return this.found.filter(
      ({ config }) => !names.has(config.name.toLowerCase()) && !launches.has(launchKey(config)),
    );
  }

  view(): SetupView {
    const settings = this.deps.settings.get();
    const status = new Map(this.deps.mcp.status().map((entry) => [entry.name, entry]));
    const entry = (server: McpServerConfig, source: McpServerView["source"]): McpServerView => {
      const live = status.get(server.name);
      return {
        ...shown(server),
        source,
        connected: live?.connected ?? false,
        connecting: live?.connecting ?? false,
        promptCount: live?.promptCount ?? 0,
        error: live?.error ?? null,
      };
    };
    const saved = this.deps.envFile.values();
    const shellWins: SetupView["shellWins"] = {};
    for (const name of settableEnv(this.config)) {
      const wins = this.deps.envFile.shellWins(name, saved);
      if (wins) shellWins[name] = wins;
    }
    return {
      complete: settings.setupComplete,
      instructions: settings.instructions,
      envFile: this.deps.envFile.file,
      shellWins,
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
      foundServers: this.notSetUp().map(({ id, config, from, blocked }) => ({
        id,
        ...shown(config),
        from,
        blocked,
      })),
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
    this.savedEnv.add(name);
    // Values such as a sign-in folder expand into the config, so it is read again.
    const reload = ++this.reloads;
    const config = await this.deps.loadConfig();
    if (reload !== this.reloads) return this.view();
    this.config = config;
    this.deps.engine.setConfig(this.config);
    // Only now, so no prompt meets the old sign-in and pauses the account again.
    this.deps.engine.signInsChanged(this.savedEnv);
    this.savedEnv.clear();
    await this.deps.mcp.setServers(this.servers());
    return this.view();
  }

  async addMcpServer(input: McpServerInput): Promise<SetupView> {
    return this.saveServer(mcpServerFromLocation(input, this.deps.platform));
  }

  /**
   * Adds a server another app has set up. The page sends only its id: the command, arguments and
   * variables are read again here, and an entry edited since it was listed no longer matches, so
   * what starts is what was shown.
   */
  async addFoundServer(id: unknown): Promise<SetupView> {
    await this.lookForServers();
    const server = this.notSetUp().find((entry) => entry.id === id);
    if (!server) {
      throw new RequestError("That server is already set up, or changed since it was listed");
    }
    if (server.blocked) throw new RequestError(server.blocked);
    return this.saveServer(server.config);
  }

  private async saveServer(server: McpServerConfig): Promise<SetupView> {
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
