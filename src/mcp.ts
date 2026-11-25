import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpServerConfig } from "./types.ts";

const MAX_RETRY_MS = 60_000;

export interface McpPrompt {
  server: string;
  name: string;
  description?: string;
  arguments: { name: string; description?: string; required: boolean }[];
}

export interface SlashExpansion {
  /** The full prompt sent to the model: the library prompt, then your words. */
  text: string;
  /** The library prompt's name. */
  name: string;
  /** The library prompt as rendered. */
  template: string;
  /** What you typed after the command and its arguments, or "" for nothing. */
  request: string;
}

export interface McpServerStatus {
  name: string;
  connected: boolean;
  promptCount: number;
  error: string | null;
}

interface Connection {
  config: McpServerConfig;
  client: Client | null;
  error: string | null;
  promptCount: number;
  retryMs: number;
  timer: NodeJS.Timeout | null;
  /** Removed from the hub, so it must not reconnect. */
  removed: boolean;
}

function newConnection(config: McpServerConfig): Connection {
  return {
    config,
    client: null,
    error: null,
    promptCount: 0,
    retryMs: 2000,
    timer: null,
    removed: false,
  };
}

/** Connects to MCP servers over stdio and exposes their prompts for injection. */
export class McpHub {
  private connections: Connection[];
  private readonly cwd: string;
  private closing = false;

  constructor(servers: McpServerConfig[], cwd: string) {
    this.cwd = cwd;
    this.connections = servers.map(newConnection);
  }

  async connectAll(): Promise<void> {
    await Promise.all(this.connections.map((connection) => this.connect(connection)));
  }

  /**
   * Makes the hub serve exactly these servers: new or changed ones connect, and ones no longer
   * listed are closed. Unchanged servers keep their connection.
   */
  async setServers(servers: McpServerConfig[]): Promise<void> {
    const key = (config: McpServerConfig) => JSON.stringify(config);
    const current = new Map(
      this.connections.map((connection) => [key(connection.config), connection]),
    );
    const next = servers.map((config) => current.get(key(config)) ?? newConnection(config));
    const removed = this.connections.filter((connection) => !next.includes(connection));
    const added = next.filter((connection) => !this.connections.includes(connection));
    this.connections = next;
    await Promise.all(removed.map((connection) => this.disconnect(connection)));
    await Promise.all(added.map((connection) => this.connect(connection)));
  }

  private async disconnect(connection: Connection): Promise<void> {
    connection.removed = true;
    if (connection.timer) clearTimeout(connection.timer);
    connection.timer = null;
    const client = connection.client;
    connection.client = null;
    await client?.close().catch(() => {});
  }

  private async connect(connection: Connection): Promise<void> {
    if (this.closing || connection.removed) return;
    const { config } = connection;
    const client = new Client({ name: "model-switchboard", version: "0.1.0" });
    const transport = new StdioClientTransport({
      command: config.command === "node" ? process.execPath : config.command,
      args: config.args.map((arg) =>
        /\.[cm]?[jt]s$/.test(arg) && !path.isAbsolute(arg) ? path.resolve(this.cwd, arg) : arg,
      ),
      cwd: this.cwd,
      // Only the safe default variables, so API keys never reach MCP servers.
      env: { ...getDefaultEnvironment(), ...config.env },
      stderr: "ignore",
    });
    client.onclose = () => {
      if (connection.client !== client) return;
      connection.client = null;
      connection.error = "Disconnected";
      this.scheduleRetry(connection);
    };
    try {
      await client.connect(transport);
      const { prompts } = await client.listPrompts();
      if (connection.removed) {
        await client.close().catch(() => {});
        return;
      }
      connection.client = client;
      connection.error = null;
      connection.promptCount = prompts.length;
      connection.retryMs = 2000;
    } catch (error) {
      connection.client = null;
      connection.error = error instanceof Error ? error.message : "Connection failed";
      await client.close().catch(() => {});
      this.scheduleRetry(connection);
    }
  }

  private scheduleRetry(connection: Connection): void {
    if (this.closing || connection.removed || connection.timer) return;
    connection.timer = setTimeout(() => {
      connection.timer = null;
      void this.connect(connection);
    }, connection.retryMs);
    connection.timer.unref();
    connection.retryMs = Math.min(connection.retryMs * 2, MAX_RETRY_MS);
  }

  status(): McpServerStatus[] {
    return this.connections.map((connection) => ({
      name: connection.config.name,
      connected: connection.client !== null,
      promptCount: connection.promptCount,
      error: connection.error,
    }));
  }

  /** Prompts are re-read on each call, so edits in the library show up without a restart. */
  async listPrompts(): Promise<McpPrompt[]> {
    const results = await Promise.all(
      this.connections.map(async (connection) => {
        if (!connection.client) return [];
        try {
          const { prompts } = await connection.client.listPrompts();
          connection.promptCount = prompts.length;
          return prompts.map((prompt) => ({
            server: connection.config.name,
            name: prompt.name,
            description: prompt.description,
            arguments: (prompt.arguments ?? []).map((argument) => ({
              name: argument.name,
              description: argument.description,
              required: argument.required ?? false,
            })),
          }));
        } catch (error) {
          connection.error = error instanceof Error ? error.message : "Could not list prompts";
          return [];
        }
      }),
    );
    return results.flat();
  }

  async renderPrompt(
    server: string,
    name: string,
    args: Record<string, string> = {},
  ): Promise<string> {
    const connection = this.connections.find((entry) => entry.config.name === server);
    if (!connection) throw new Error(`Unknown MCP server: ${server}`);
    if (!connection.client) throw new Error(`MCP server ${server} is not connected`);
    const result = await connection.client.getPrompt({ name, arguments: args });
    return result.messages
      .map((message) => (message.content.type === "text" ? message.content.text : ""))
      .filter(Boolean)
      .join("\n\n");
  }

  /**
   * Expands `/prompt-name key=value more text`. Returns null if no such prompt exists. `text` is
   * the whole expansion; `template` and `request` are its two parts, the library prompt and the
   * words you typed after it, so the router can weigh them separately.
   */
  async expandSlash(input: string): Promise<SlashExpansion | null> {
    const match = input.match(/^\/(?:([\w-]+):)?([\w-]+)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const [, serverName, name, rest = ""] = match;
    const prompts = await this.listPrompts();
    const prompt = prompts.find(
      (entry) => entry.name === name && (!serverName || entry.server === serverName),
    );
    if (!prompt) return null;

    const { args, remainder } = parseSlashArgs(rest);
    const rendered = await this.renderPrompt(prompt.server, prompt.name, args);
    return {
      text: remainder ? `${rendered}\n\n${remainder}` : rendered,
      name: prompt.name,
      template: rendered,
      request: remainder,
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(
      this.connections.map(async (connection) => {
        if (connection.timer) clearTimeout(connection.timer);
        const client = connection.client;
        connection.client = null;
        await client?.close().catch(() => {});
      }),
    );
  }
}

export function parseSlashArgs(input: string): {
  args: Record<string, string>;
  remainder: string;
} {
  const args: Record<string, string> = {};
  let rest = input.trimStart();
  const pair = /^([A-Za-z_][\w-]*)=(?:"([^"]*)"|'([^']*)'|(\S*))(?:\s+|$)/;
  for (let match = rest.match(pair); match; match = rest.match(pair)) {
    args[match[1] as string] = match[2] ?? match[3] ?? match[4] ?? "";
    rest = rest.slice(match[0].length);
  }
  return { args, remainder: rest.trim() };
}
