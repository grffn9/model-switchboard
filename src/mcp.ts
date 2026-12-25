import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { mcpSecrets, redactKeys } from "model-backends";
import { scrubbed } from "./mcp-secrets.ts";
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

/** An error's message, without any token the server was given: it is logged and shown. */
function errorText(error: unknown, config: McpServerConfig, fallback: string): string {
  return error instanceof Error ? scrubbed(error.message, config) : fallback;
}

/** The server's prompts, or none without asking if it doesn't offer any, as with only tools. */
async function promptsOf(client: Client) {
  if (!client.getServerCapabilities()?.prompts) return [];
  return (await client.listPrompts()).prompts;
}

/** Connects to MCP servers over stdio and exposes their prompts for injection. */
export class McpHub {
  private connections: Connection[];
  /** Of every server since start: an agent may still quote one that has been removed. */
  private readonly secrets = new Set<string>();
  private readonly cwd: string;
  private closing = false;

  constructor(servers: McpServerConfig[], cwd: string) {
    this.cwd = cwd;
    this.connections = servers.map(newConnection);
    this.remember(servers);
  }

  async connectAll(): Promise<void> {
    await Promise.all(this.connections.map((connection) => this.connect(connection)));
  }

  /**
   * Makes the hub serve exactly these servers: new or changed ones connect, and ones no longer
   * listed are closed. Unchanged servers keep their connection.
   */
  async setServers(servers: McpServerConfig[]): Promise<void> {
    this.remember(servers);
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

  /**
   * The servers as an agent's CLI starts them (see GenerateInput's `mcpServers`). It runs them
   * from the folder the agent works in, so relative paths become full ones. A server that isn't
   * connected here is included, since a CLI starts its own copy. No CLI is passed a server's
   * `cwd` yet, so there it starts in the folder the agent works in (see the README).
   */
  agentServers(): McpServerConfig[] {
    return this.connections.map(({ config }) => ({ ...config, ...this.launch(config) }));
  }

  private remember(servers: McpServerConfig[]): void {
    for (const secret of servers.flatMap(mcpSecrets)) this.secrets.add(secret);
  }

  /** `text` with [key] in place of the servers' secrets, for what is posted where others read it. */
  withoutSecrets(text: string): string {
    return redactKeys(text, [...this.secrets]);
  }

  /** The folder a server starts in: its own, or else the hub's. */
  private folder({ cwd = "" }: McpServerConfig): string {
    return path.resolve(this.cwd, cwd);
  }

  /** How to start a server, with the paths it names, relative to its folder, in full. */
  private launch(config: McpServerConfig): { command: string; args: string[] } {
    const { command, args } = config;
    const folder = this.folder(config);
    const full = (text: string, isPath: RegExp) =>
      isPath.test(text) && !path.isAbsolute(text) ? path.resolve(folder, text) : text;
    return {
      command: command === "node" ? process.execPath : full(command, /^\.{1,2}[\\/]/),
      args: args.map((arg) => full(arg, /^\.{1,2}[\\/]|\.(?:[cm]?[jt]s|py)$/)),
    };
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
      ...this.launch(config),
      cwd: this.folder(config),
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
      const prompts = await promptsOf(client);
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
      connection.error = errorText(error, config, "Connection failed");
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
          const prompts = await promptsOf(connection.client);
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
          connection.error = errorText(error, connection.config, "Could not list prompts");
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
    const result = await connection.client
      .getPrompt({ name, arguments: args })
      .catch((error: unknown) => {
        throw new Error(errorText(error, connection.config, "Could not read the prompt"));
      });
    return result.messages
      .map((message) => (message.content.type === "text" ? message.content.text : ""))
      .filter(Boolean)
      .join("\n\n");
  }

  /**
   * Expands a library prompt named at the start of a message, either as `/prompt-name key=value
   * more text` or in words, as in "Load the implement feature prompt. Implement …". Returns null
   * if the message names no prompt in the library.
   */
  async expand(input: string): Promise<SlashExpansion | null> {
    return input.startsWith("/") ? this.expandSlash(input) : this.expandWords(input);
  }

  /**
   * Expands `/prompt-name key=value more text`. Returns null if no such prompt exists. `text` is
   * the whole expansion; `template` and `request` are its two parts, the library prompt and the
   * words you typed after it, so the router can weigh them separately.
   */
  async expandSlash(input: string): Promise<SlashExpansion | null> {
    const match = input.match(/^\/(?:([\w-]+):)?([\w-]+)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const [, serverName, name = "", rest = ""] = match;
    const prompt = findPrompt(await this.listPrompts(), name, serverName);
    if (!prompt) return null;
    const { args, remainder } = parseSlashArgs(rest);
    return this.build(prompt, args, remainder);
  }

  /**
   * Expands "Load the <name> prompt …" (or use, run, apply), where the name may be spelled with
   * spaces, hyphens or underscores. What follows the phrase is your request.
   */
  private async expandWords(input: string): Promise<SlashExpansion | null> {
    const lead = input.match(LOAD_PHRASE);
    if (!lead) return null;
    const after = input.slice(lead[0].length);
    // A name can itself end in "prompt" (create-prompt), so try each "prompt" as the phrase's end.
    const ends = [...after.matchAll(/\s+prompt\b/gi)];
    if (!ends.length) return null;
    const prompts = await this.listPrompts();
    for (const end of ends) {
      const named = after.slice(0, end.index).match(/^(?:([\w-]+):)?([\w\s-]+)$/);
      if (!named) continue;
      const [, serverName, name = ""] = named;
      const prompt = findPrompt(prompts, name, serverName);
      if (!prompt) continue;
      const rest = after.slice(end.index + end[0].length).replace(PHRASE_TAIL, "");
      return this.build(prompt, {}, rest.trim());
    }
    return null;
  }

  private async build(
    prompt: McpPrompt,
    args: Record<string, string>,
    request: string,
  ): Promise<SlashExpansion> {
    const rendered = await this.renderPrompt(prompt.server, prompt.name, args);
    return {
      text: request ? `${rendered}\n\n${request}` : rendered,
      name: prompt.name,
      template: rendered,
      request,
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

/** "Load the", "please use my", "run" …, at the very start of a message. */
const LOAD_PHRASE = /^\s*(?:please\s+)?(?:load|use|run|apply)\s+(?:(?:the|my)\s+)?/i;
/** What may sit between the phrase and your request: "from the library", punctuation, "and then". */
const PHRASE_TAIL =
  /^(?:\s+from\s+(?:the\s+|my\s+)?(?:prompt[\s_-]*)?library)?[\s.:;,!-]*(?:(?:and\s+)?then\b|and\b)?[\s,]*/i;

const nameKey = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-");

/** A word's rough stem, so "implementation" and "implement" or "creation" and "create" agree. */
function stem(word: string): string {
  const trimmed = word.replace(/(?:ions?|ings?|ed|es|s|e)$/, "");
  const base = trimmed.length >= 3 ? trimmed : word;
  return base.length >= 5 && base.endsWith("at") ? base.slice(0, -2) : base;
}

/** The name's words, stemmed and sorted, so word order and form don't matter. */
const looseKey = (name: string) =>
  nameKey(name).split("-").filter(Boolean).map(stem).sort().join("-");

/**
 * The prompt with this name: exactly, else ignoring case and spaces, hyphens or underscores, else
 * by its words in any order and form ("feature implementation" for implement-feature) when only
 * one prompt fits.
 */
function findPrompt(prompts: McpPrompt[], name: string, server?: string): McpPrompt | undefined {
  const candidates = prompts.filter((entry) => !server || entry.server === server);
  const exact =
    candidates.find((entry) => entry.name === name) ??
    candidates.find((entry) => nameKey(entry.name) === nameKey(name));
  if (exact) return exact;
  const loose = candidates.filter((entry) => looseKey(entry.name) === looseKey(name));
  return loose.length === 1 ? loose[0] : undefined;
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
