import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Prompt } from "@modelcontextprotocol/sdk/types.js";
import { mcpSecrets, redactKeys } from "model-backends";
import { scrubbed } from "./mcp-secrets.ts";
import type { McpServerConfig } from "./types.ts";

const MAX_RETRY_MS = 60_000;

/**
 * The longest a message that names a library prompt waits for servers still connecting, and then
 * for the prompt's text: enough for a slow start, short enough that a server that never answers
 * doesn't hold every message.
 */
const PROMPT_WAIT_MS = 15_000;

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
  /** Its first connection has no result yet. A later retry leaves it offline, with the reason. */
  connecting: boolean;
  promptCount: number;
  error: string | null;
}

/** A server's state as the log shows it. */
export function mcpLine({ name, connected, connecting, promptCount, error }: McpServerStatus) {
  if (connecting) return `MCP ${name}: connecting`;
  return `MCP ${name}: ${connected ? `${promptCount} prompts` : `offline (${error})`}`;
}

interface Connection {
  config: McpServerConfig;
  client: Client | null;
  /** Until its first connection succeeds or fails, or it is removed. */
  connecting: boolean;
  /** Settles when `connecting` ends. */
  settled: Promise<void>;
  settle: () => void;
  /** The connection being made, which ends once its process has if it fails. One at a time. */
  attempt: Promise<void> | null;
  /** Ends that attempt and its process. */
  cancel: (() => Promise<void>) | null;
  error: string | null;
  promptCount: number;
  retryMs: number;
  timer: NodeJS.Timeout | null;
  /** Removed from the hub, so it must not reconnect. */
  removed: boolean;
}

function newConnection(config: McpServerConfig): Connection {
  const { promise, resolve } = Promise.withResolvers<void>();
  const connection: Connection = {
    config,
    client: null,
    connecting: true,
    settled: promise,
    settle: () => {
      connection.connecting = false;
      resolve();
    },
    attempt: null,
    cancel: null,
    error: null,
    promptCount: 0,
    retryMs: 2000,
    timer: null,
    removed: false,
  };
  return connection;
}

function statusOf(connection: Connection): McpServerStatus {
  return {
    name: connection.config.name,
    connected: connection.client !== null,
    connecting: connection.connecting,
    promptCount: connection.promptCount,
    error: connection.error,
  };
}

/** An error's message, without any token the server was given: it is logged and shown. */
function errorText(error: unknown, config: McpServerConfig, fallback: string): string {
  return error instanceof Error ? scrubbed(error.message, config) : fallback;
}

/** The server's prompts, or none without asking if it doesn't offer any, as with only tools. */
async function promptsOf(client: Client, signal?: AbortSignal): Promise<Prompt[]> {
  if (!client.getServerCapabilities()?.prompts) return [];
  const prompts: Prompt[] = [];
  const asked = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listPrompts(cursor === undefined ? undefined : { cursor }, {
      signal,
    });
    prompts.push(...page.prompts);
    cursor = page.nextCursor;
    // A server that repeats a cursor would otherwise be asked forever.
    if (cursor !== undefined && asked.has(cursor)) break;
    if (cursor !== undefined) asked.add(cursor);
  } while (cursor !== undefined);
  return prompts;
}

/** Aborts after `ms`, or when `signal` does. Call `end` once nothing waits on it any more. */
function waitLimit(ms: number, signal?: AbortSignal) {
  const waited = new AbortController();
  const stop = () => waited.abort();
  const timer = setTimeout(stop, ms);
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  const end = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  };
  return { signal: waited.signal, end };
}

/** Connects to MCP servers over stdio and exposes their prompts for injection. */
export class McpHub {
  private connections: Connection[];
  /** Of every server since start: an agent may still quote one that has been removed. */
  private readonly secrets = new Set<string>();
  private readonly cwd: string;
  /** Removed servers whose processes haven't ended yet. */
  private readonly ending = new Set<Promise<void>>();
  private readonly promptWaitMs: number;
  private closing = false;

  constructor(servers: McpServerConfig[], cwd: string, promptWaitMs = PROMPT_WAIT_MS) {
    this.cwd = cwd;
    this.promptWaitMs = promptWaitMs;
    this.connections = servers.map(newConnection);
    this.remember(servers);
  }

  /**
   * Connects to every server, and passes on each one's result as soon as it's known. A server
   * that never answers takes until the client's time limit, so don't hold anything up for this.
   */
  async connectAll(onResult?: (status: McpServerStatus) => void): Promise<void> {
    await Promise.all(
      this.connections.map(async (connection) => {
        const attempt = this.connect(connection);
        await connection.settled;
        if (!connection.removed) onResult?.(statusOf(connection));
        await attempt;
      }),
    );
  }

  /**
   * Makes the hub serve exactly these servers: new or changed ones connect, and ones no longer
   * listed are closed. Unchanged servers keep their connection, or go on connecting. It returns
   * once the new ones have a result.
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
    for (const connection of removed) this.disconnect(connection);
    // A server you remove and add straight back starts only once its first process has ended.
    await Promise.all(this.ending);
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

  /** Ends a server for good, also one that is still connecting. `ending` holds it until it has. */
  private disconnect(connection: Connection): void {
    connection.removed = true;
    connection.settle();
    if (connection.timer) clearTimeout(connection.timer);
    connection.timer = null;
    const { client, attempt, cancel } = connection;
    connection.client = null;
    const end = async () => {
      await Promise.allSettled([client?.close(), cancel?.()]);
      await attempt;
    };
    const ended = end().finally(() => this.ending.delete(ended));
    this.ending.add(ended);
  }

  /** Connects to a server, or joins the attempt under way, so no server is started twice. */
  private connect(connection: Connection): Promise<void> {
    if (this.closing || connection.removed || connection.client) return Promise.resolve();
    connection.attempt ??= this.start(connection).finally(() => {
      connection.attempt = null;
      connection.cancel = null;
    });
    return connection.attempt;
  }

  private async start(connection: Connection): Promise<void> {
    const { config } = connection;
    const client = new Client({ name: "model-switchboard", version: "0.1.0" });
    const transport = new StdioClientTransport({
      ...this.launch(config),
      cwd: this.folder(config),
      // Only the safe default variables, so API keys never reach MCP servers.
      env: { ...getDefaultEnvironment(), ...config.env },
      stderr: "ignore",
    });
    // The transport's own close waits for the process only the first time it's called, and a failed
    // connect makes that call without waiting. Shared, every caller waits until it has ended.
    const close = transport.close.bind(transport);
    let closed: Promise<void> | undefined;
    transport.close = () => (closed ??= close());
    const cancelled = new AbortController();
    connection.cancel = async () => {
      await transport.close();
      // Something the server started can keep its output open, and then the client hears nothing.
      cancelled.abort();
    };
    client.onclose = () => {
      if (connection.client !== client) return;
      connection.client = null;
      connection.error = "Disconnected";
      this.scheduleRetry(connection);
    };
    try {
      await client.connect(transport, { signal: cancelled.signal });
      const prompts = await promptsOf(client, cancelled.signal);
      if (connection.removed) {
        await transport.close().catch(() => {});
        return;
      }
      connection.client = client;
      connection.error = null;
      connection.promptCount = prompts.length;
      connection.retryMs = 2000;
      connection.settle();
    } catch (error) {
      connection.client = null;
      connection.error = errorText(error, config, "Connection failed");
      connection.settle();
      await transport.close().catch(() => {});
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
    return this.connections.map(statusOf);
  }

  /**
   * Prompts are re-read on each call, so edits in the library show up without a restart. Servers
   * that haven't answered when `signal` aborts are left out.
   */
  async listPrompts(signal?: AbortSignal): Promise<McpPrompt[]> {
    const results = await Promise.all(
      this.connections.map(async (connection) => {
        if (!connection.client) return [];
        try {
          const prompts = await promptsOf(connection.client, signal);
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
          if (!signal?.aborted) {
            connection.error = errorText(error, connection.config, "Could not list prompts");
          }
          return [];
        }
      }),
    );
    return results.flat();
  }

  /** A prompt's text. It waits for the server up to `promptWaitMs`, or until `signal` aborts. */
  async renderPrompt(
    server: string,
    name: string,
    args: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<string> {
    const connection = this.connections.find((entry) => entry.config.name === server);
    if (!connection) throw new Error(`Unknown MCP server: ${server}`);
    if (!connection.client) {
      const state = connection.connecting ? "still connecting" : "not connected";
      throw new Error(`MCP server ${server} is ${state}`);
    }
    const limit = waitLimit(this.promptWaitMs, signal);
    const result = await connection.client
      .getPrompt({ name, arguments: args }, { signal: limit.signal })
      .catch((error: unknown) => {
        if (signal?.aborted) throw new Error("Cancelled");
        if (limit.signal.aborted) {
          const seconds = this.promptWaitMs / 1000;
          throw new Error(
            `MCP server ${server} didn't return the prompt ${name} within ${seconds} seconds`,
          );
        }
        throw new Error(errorText(error, connection.config, "Could not read the prompt"));
      })
      .finally(limit.end);
    return result.messages
      .map((message) => (message.content.type === "text" ? message.content.text : ""))
      .filter(Boolean)
      .join("\n\n");
  }

  /**
   * Expands a library prompt named at the start of a message, either as `/prompt-name key=value
   * more text` or in words, as in "Load the implement feature prompt. Implement …". Returns null
   * if the message names no prompt in the library. A server still connecting may have the prompt,
   * so a message that seems to name one waits for it (see findSoon), or until `signal` aborts. It
   * throws if the prompt is found but its text can't be read.
   */
  async expand(input: string, signal?: AbortSignal): Promise<SlashExpansion | null> {
    return input.startsWith("/")
      ? this.expandSlash(input, signal)
      : this.expandWords(input, signal);
  }

  /**
   * What `search` finds in the library. While servers are still connecting, only a prompt with
   * the exact name counts, since a loose name could fit one of theirs better. Otherwise it looks
   * again as each one connects or fails, and settles for what is there after `promptWaitMs`. That
   * limit, and `signal`, also end the wait for a connected server that has stopped answering.
   */
  private async findSoon<T>(
    search: (prompts: McpPrompt[], exactOnly: boolean) => T | null,
    server?: string,
    signal?: AbortSignal,
  ): Promise<T | null> {
    const { promise: over, resolve } = Promise.withResolvers<void>();
    const waited = waitLimit(this.promptWaitMs, signal);
    waited.signal.addEventListener("abort", () => resolve(), { once: true });
    let prompts: McpPrompt[] = [];
    try {
      for (;;) {
        // Before the prompts are read, so a server that connects meanwhile is looked at again.
        const pending = this.connections.filter(
          ({ config, connecting }) => connecting && (!server || config.name === server),
        );
        // Once the wait is over, nothing more is asked: what was read before is what is there.
        if (!waited.signal.aborted) prompts = await this.listPrompts(waited.signal);
        const last = waited.signal.aborted || !pending.length;
        const found = search(prompts, !last);
        if (found || last) return found;
        await Promise.race([over, ...pending.map(({ settled }) => settled)]);
      }
    } finally {
      waited.end();
    }
  }

  /**
   * Expands `/prompt-name key=value more text`. Returns null if no such prompt exists. `text` is
   * the whole expansion; `template` and `request` are its two parts, the library prompt and the
   * words you typed after it, so the router can weigh them separately.
   */
  async expandSlash(input: string, signal?: AbortSignal): Promise<SlashExpansion | null> {
    const match = input.match(/^\/(?:([\w-]+):)?([\w-]+)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const [, serverName, name = "", rest = ""] = match;
    const prompt = await this.findSoon(
      (prompts, exactOnly) => findPrompt(prompts, name, serverName, exactOnly) ?? null,
      serverName,
      signal,
    );
    if (!prompt) return null;
    const { args, remainder } = parseSlashArgs(rest);
    return this.build(prompt, args, remainder, signal);
  }

  /**
   * Expands "Load the <name> prompt …" (or use, run, apply), where the name may be spelled with
   * spaces, hyphens or underscores. What follows the phrase is your request.
   */
  private async expandWords(input: string, signal?: AbortSignal): Promise<SlashExpansion | null> {
    const lead = input.match(LOAD_PHRASE);
    if (!lead) return null;
    const after = input.slice(lead[0].length);
    // A name can itself end in "prompt" (create-prompt), so try each "prompt" as the phrase's end.
    const ends = [...after.matchAll(/\s+prompt\b/gi)];
    if (!ends.length) return null;
    const names = ends.flatMap((end) => {
      const named = after.slice(0, end.index).match(/^(?:([\w-]+):)?([\w\s-]+)$/);
      if (!named) return [];
      const [, server, name = ""] = named;
      return [{ server, name, rest: after.slice(end.index + end[0].length) }];
    });
    if (!names.length) return null;
    const found = await this.findSoon(
      (prompts, exactOnly) => {
        for (const { server, name, rest } of names) {
          const prompt = findPrompt(prompts, name, server, exactOnly);
          if (prompt) return { prompt, rest };
        }
        return null;
      },
      undefined,
      signal,
    );
    if (!found) return null;
    return this.build(found.prompt, {}, found.rest.replace(PHRASE_TAIL, "").trim(), signal);
  }

  private async build(
    prompt: McpPrompt,
    args: Record<string, string>,
    request: string,
    signal?: AbortSignal,
  ): Promise<SlashExpansion> {
    const rendered = await this.renderPrompt(prompt.server, prompt.name, args, signal);
    return {
      text: request ? `${rendered}\n\n${request}` : rendered,
      name: prompt.name,
      template: rendered,
      request,
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const connection of this.connections) this.disconnect(connection);
    await Promise.all(this.ending);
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
 * one prompt fits. `exactOnly` leaves that last way out.
 */
function findPrompt(
  prompts: McpPrompt[],
  name: string,
  server?: string,
  exactOnly = false,
): McpPrompt | undefined {
  const candidates = prompts.filter((entry) => !server || entry.server === server);
  const exact =
    candidates.find((entry) => entry.name === name) ??
    candidates.find((entry) => nameKey(entry.name) === nameKey(name));
  if (exact || exactOnly) return exact;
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
