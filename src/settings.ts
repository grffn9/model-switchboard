import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { McpServerConfig } from "./types.ts";

export const MAX_INSTRUCTIONS = 20_000;

/**
 * What first-run setup saves on this machine. API keys are not here: they go in .env. The
 * instructions are your own text, so this file stays out of the usage database.
 */
export interface Settings {
  setupComplete: boolean;
  /** Sent to every model with each prompt. Empty for none. */
  instructions: string;
  /**
   * MCP servers added in setup, on top of the ones in the config file. Their environment variables
   * can be tokens, so like .env this file is readable only by you and never sent to the page.
   */
  mcpServers: McpServerConfig[];
}

const DEFAULTS: Settings = { setupComplete: false, instructions: "", mcpServers: [] };

/** What stops an entry being used as a server: the field at fault, never its value. */
function serverProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return "not an object";
  const server = value as Record<keyof McpServerConfig, unknown>;
  const isText = (entry: unknown) => typeof entry === "string";
  if (!isText(server.name)) return "name";
  if (!isText(server.command)) return "command";
  if (!Array.isArray(server.args) || !server.args.every(isText)) return "args";
  if (server.cwd !== undefined && !isText(server.cwd)) return "cwd";
  const { env } = server;
  if (env === undefined) return null;
  if (typeof env !== "object" || env === null) return "env";
  return Object.values(env).every(isText) ? null : "env";
}

function isServer(value: unknown): value is McpServerConfig {
  return serverProblem(value) === null;
}

/** Node has these, but TypeScript's ES2024 library doesn't describe them yet. */
const exactJson = JSON as unknown as {
  parse(
    text: string,
    reviver: (key: string, value: unknown, context: { source?: string }) => unknown,
  ): unknown;
  rawJSON(text: string): unknown;
};

/**
 * The entries that can't be used as servers, to be written back as they were. Numbers keep their
 * original digits, since a token typed without quotes can be too long for a JavaScript number.
 */
function unusableServers(text: string, servers: unknown[]): unknown[] {
  if (servers.every(isServer)) return [];
  const exact = exactJson.parse(text, (_key, value, { source }) =>
    typeof value === "number" && source !== undefined ? exactJson.rawJSON(source) : value,
  ) as { mcpServers: unknown[] };
  return exact.mcpServers.filter((_entry, index) => !isServer(servers[index]));
}

/** The settings file's contents, or why there are none to use. */
type Read =
  | { state: "ok"; raw: Partial<Record<keyof Settings, unknown>>; text: string }
  | { state: "missing" }
  /** Read, but not settings, such as after a hand edit. */
  | { state: "damaged" }
  /** There, but not readable now. */
  | { state: "unreadable"; error: unknown };

/**
 * Reads and writes the settings file. A missing, damaged or unreadable file means a first run, and
 * saving never loses what a damaged or unreadable one holds: MCP servers and their tokens may be
 * nowhere else. For the same reason, a server entry that can't be used stays in the file.
 */
export class SettingsStore {
  readonly file: string;
  /** The last problem logged, since the file is read far more often than it changes. */
  private logged = "";

  constructor(file: string) {
    this.file = file;
  }

  private read(): Read {
    let text: string;
    try {
      // Without the byte order mark some Windows editors put first.
      text = readFileSync(this.file, "utf8").replace(/^\uFEFF/, "");
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      return missing ? { state: "missing" } : { state: "unreadable", error };
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { state: "damaged" };
      }
      return { state: "ok", raw, text };
    } catch {
      return { state: "damaged" };
    }
  }

  get(): Settings {
    const read = this.read();
    if (read.state === "ok") this.logUnusable(read.raw.mcpServers ?? []);
    // Never the parse error, which quotes the file and so could print a token.
    else if (read.state === "damaged") {
      this.logOnce(
        `${this.file} isn't valid settings, so none of it is used and setup starts over. Fix it there, or save in setup, which keeps the original beside it.`,
      );
    }
    return this.settingsFrom(read);
  }

  /** Says which entries can't be used by place and field only: any value could be a token. */
  private logUnusable(servers: unknown): void {
    let message = "";
    if (!Array.isArray(servers)) {
      message = `mcpServers in ${this.file} isn't a list, so none of its MCP servers are used`;
    } else {
      const problems = servers.flatMap((server, index) => {
        const problem = serverProblem(server);
        return problem === null ? [] : [`#${index + 1} (${problem})`];
      });
      if (problems.length > 0) {
        message = `Some MCP servers in ${this.file} can't be used until they're fixed there: ${problems.join(", ")}`;
      }
    }
    this.logOnce(message);
  }

  /** Logs a problem unless it was the last one logged. An empty message means there is none now. */
  private logOnce(message: string): void {
    if (message && message !== this.logged) console.error(message);
    this.logged = message;
  }

  private settingsFrom(read: Read): Settings {
    if (read.state !== "ok") return { ...DEFAULTS, mcpServers: [] };
    const { raw } = read;
    return {
      setupComplete: raw.setupComplete === true,
      instructions: typeof raw.instructions === "string" ? raw.instructions : "",
      mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers.filter(isServer) : [],
    };
  }

  update(patch: Partial<Settings>): Settings {
    if (patch.instructions !== undefined && patch.instructions.length > MAX_INSTRUCTIONS) {
      throw new Error(`Instructions can be at most ${MAX_INSTRUCTIONS} characters`);
    }
    const read = this.read();
    if (read.state === "unreadable") {
      const reason = read.error instanceof Error ? read.error.message : String(read.error);
      throw new Error(`Couldn't read ${this.file}, so nothing was saved: ${reason}`);
    }
    const next = { ...this.settingsFrom(read), ...patch };
    const saved = read.state === "ok" ? (read.raw.mcpServers ?? []) : [];
    const unusable =
      read.state === "ok" && Array.isArray(saved) ? unusableServers(read.text, saved) : [];
    const contents = { ...next, mcpServers: [...next.mcpServers, ...unusable] };
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(contents, null, 2)}\n`, { mode: 0o600 });
    if (read.state === "damaged" || !Array.isArray(saved)) this.keepDamaged();
    renameSync(temp, this.file);
    return next;
  }

  /** Renames the file being replaced, which keeps its permissions, to a name nothing else has. */
  private keepDamaged(): void {
    const base = `${this.file}.damaged-${Date.now()}`;
    let kept = base;
    for (let count = 2; existsSync(kept); count++) kept = `${base}-${count}`;
    renameSync(this.file, kept);
    // Never the parse error, which quotes the file and so could print a token.
    console.error(`${this.file} wasn't valid settings. The original is kept as ${kept}`);
  }
}
