import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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

/** Reads and writes the settings file. A missing or unreadable file means a first run. */
export class SettingsStore {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  get(): Settings {
    let raw: Partial<Settings>;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Settings>;
    } catch {
      return { ...DEFAULTS, mcpServers: [] };
    }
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
    const next = { ...this.get(), ...patch };
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.file);
    return next;
  }
}
