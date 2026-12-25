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

function isServer(value: unknown): value is McpServerConfig {
  const server = value as McpServerConfig;
  return (
    typeof server?.name === "string" &&
    typeof server.command === "string" &&
    Array.isArray(server.args) &&
    server.args.every((arg) => typeof arg === "string") &&
    (server.cwd === undefined || typeof server.cwd === "string") &&
    (server.env === undefined ||
      (typeof server.env === "object" &&
        server.env !== null &&
        Object.values(server.env).every((entry) => typeof entry === "string")))
  );
}

/** The settings file's contents, or why there are none to use. */
type Read =
  | { state: "ok"; raw: Partial<Settings> }
  | { state: "missing" }
  /** Read, but not settings, such as after a hand edit. */
  | { state: "damaged" }
  /** There, but not readable now. */
  | { state: "unreadable"; error: unknown };

/**
 * Reads and writes the settings file. A missing, damaged or unreadable file means a first run, and
 * saving never loses what a damaged or unreadable one holds: MCP servers and their tokens may be
 * nowhere else.
 */
export class SettingsStore {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private read(): Read {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      return missing ? { state: "missing" } : { state: "unreadable", error };
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { state: "damaged" };
      }
      return { state: "ok", raw };
    } catch {
      return { state: "damaged" };
    }
  }

  get(): Settings {
    return this.settingsFrom(this.read());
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
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    if (read.state === "damaged") this.keepDamaged();
    renameSync(temp, this.file);
    return next;
  }

  /** Renames the damaged file, which keeps its permissions, to a name nothing else has. */
  private keepDamaged(): void {
    const base = `${this.file}.damaged-${Date.now()}`;
    let kept = base;
    for (let count = 2; existsSync(kept); count++) kept = `${base}-${count}`;
    renameSync(this.file, kept);
    // Never the parse error, which quotes the file and so could print a token.
    console.error(`${this.file} wasn't valid settings. The original is kept as ${kept}`);
  }
}
