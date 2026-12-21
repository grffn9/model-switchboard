import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { listFolders } from "./folders.ts";
import type { McpServerConfig } from "./types.ts";

type Env = Record<string, string | undefined>;
type Raw = Record<string, unknown>;

/** Where one app keeps MCP servers. */
export interface ConfigPlace {
  kind: "claude-desktop" | "claude-code" | "project" | "vscode";
  /** How setup names it, such as "Claude Desktop". */
  label: string;
  file: string;
}

/** A stdio server another app has set up. Its config can hold tokens, so it stays on the server. */
export interface FoundServer {
  /** Names this exact server, command and variables included, without giving any of them away. */
  id: string;
  config: McpServerConfig;
  from: { label: string; file: string }[];
  /** Why it can't be added as it is, or null when it can. */
  blocked: string | null;
}

export interface FindOptions {
  home: string;
  env: Env;
  platform: NodeJS.Platform;
  /** The folders your projects are in, whose own .mcp.json files are read too. */
  roots: string[];
}

/** New on each start, so an id can't be used to test guesses at a token. */
const ID_KEY = randomBytes(32);

const isRecord = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The files each app documents for this OS, whether or not they exist. */
export function configPlaces(options: Omit<FindOptions, "roots">): ConfigPlace[] {
  const { home, env, platform } = options;
  const { join } = platform === "win32" ? path.win32 : path.posix;
  const appData =
    platform === "win32"
      ? env.APPDATA || join(home, "AppData", "Roaming")
      : platform === "darwin"
        ? join(home, "Library", "Application Support")
        : env.XDG_CONFIG_HOME || join(home, ".config");
  const places: ConfigPlace[] = [
    {
      kind: "claude-desktop",
      label: "Claude Desktop",
      file: join(appData, "Claude", "claude_desktop_config.json"),
    },
    { kind: "claude-code", label: "Claude Code", file: join(home, ".claude.json") },
  ];
  if (env.CLAUDE_CONFIG_DIR) {
    const file = join(env.CLAUDE_CONFIG_DIR, ".claude.json");
    places.push({ kind: "claude-code", label: "Claude Code", file });
  }
  places.push({
    kind: "vscode",
    label: "VS Code",
    file: join(appData, "Code", "User", "mcp.json"),
  });
  return places;
}

/** Claude Desktop from the Microsoft Store keeps its %APPDATA% in a folder of its own. */
async function storePlaces({ home, env, platform }: FindOptions): Promise<ConfigPlace[]> {
  if (platform !== "win32") return [];
  const packages = path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Packages");
  const names = await readdir(packages).catch(() => []);
  return names
    .filter((name) => name.startsWith("Claude_"))
    .map((name) => ({
      kind: "claude-desktop",
      label: "Claude Desktop",
      file: path.join(
        packages,
        name,
        "LocalCache",
        "Roaming",
        "Claude",
        "claude_desktop_config.json",
      ),
    }));
}

function projectPlaces(roots: string[]): ConfigPlace[] {
  const folders = [...new Set([...roots, ...listFolders(roots).map((folder) => folder.path)])];
  return folders.map((folder) => ({
    kind: "project",
    label: `${path.basename(folder) || folder}/.mcp.json`,
    file: path.join(folder, ".mcp.json"),
  }));
}

/** Parses JSON that may have comments and trailing commas, as VS Code allows. */
export function parseJsonc(source: string): unknown {
  const text = source.replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text);
  } catch {
    const keepStrings = (found: string) => (found.startsWith('"') ? found : "");
    return JSON.parse(
      text
        .replace(/"[^"\\]*(?:\\.[^"\\]*)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, keepStrings)
        .replace(/"[^"\\]*(?:\\.[^"\\]*)*"|,(?=\s*[}\]])/g, keepStrings),
    );
  }
}

/** A file's contents, or null when it is missing or can't be read or parsed. */
async function readConfig(file: string): Promise<Raw | null> {
  try {
    if (!(await stat(file)).isFile()) return null;
    const parsed = parseJsonc(await readFile(file, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    // Not reported: a parse error quotes the file, which may hold a token.
    return null;
  }
}

/** A path in a project's config starts from that project, but servers here start elsewhere. */
function fromFolder(part: string, folder: string | undefined, command = false): string {
  if (!folder || part.startsWith("-") || path.isAbsolute(part)) return part;
  const full = path.resolve(folder, part);
  if (/^\.{1,2}(?:[\\/]|$)/.test(part)) return full;
  const isPath = /[\\/]/.test(part) || (!command && path.extname(part) !== "");
  return isPath && existsSync(full) ? full : part;
}

/** The names in `${…}` placeholders. A default, as in `${NAME:-default}`, could be a secret. */
function placeholders(texts: string[]): string[] {
  const names = texts.flatMap((text) =>
    [...text.matchAll(/\$\{([^}]*)\}/g)].map((match) => {
      const [name = ""] = (match[1] ?? "").split(":-");
      const known = /^(?:(?:input|env|command|config):[\w.-]{1,60}|[A-Za-z_]\w{0,59})$/.test(name);
      return known ? `\${${name}}` : "a placeholder";
    }),
  );
  return [...new Set(names)];
}

function blockedReason(raw: Raw, config: McpServerConfig): string | null {
  const names = placeholders([
    config.command,
    ...config.args,
    ...Object.values(config.env ?? {}),
    typeof raw.cwd === "string" ? raw.cwd : "",
  ]);
  if (names.length) {
    return `It uses ${names.join(", ")}, which only the other app fills in. Add it below with the values themselves.`;
  }
  if (typeof raw.envFile === "string") {
    return "It reads its variables from a file, which can't be copied. Add it below with the variables it needs.";
  }
  if (raw.sandboxEnabled === true) {
    return "VS Code runs it in a sandbox, which it wouldn't have here.";
  }
  return null;
}

/** Names here are shorter and plainer than the other apps allow. */
function serverName(name: string): string {
  const plain = name
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return plain || "server";
}

/** One entry as a server, or null when it isn't a stdio server this app can read. */
function toServer(
  name: string,
  raw: unknown,
  folder?: string,
): Pick<FoundServer, "config" | "blocked"> | null {
  if (!isRecord(raw) || typeof raw.command !== "string" || !raw.command.trim()) return null;
  if (raw.type !== undefined && raw.type !== "stdio") return null;
  const args = raw.args ?? [];
  const env = raw.env ?? {};
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) return null;
  if (!isRecord(env)) return null;
  // VS Code takes numbers, and null for a variable to leave out.
  const pairs = Object.entries(env).filter(([, value]) => value !== null);
  if (!pairs.every(([, value]) => ["string", "number", "boolean"].includes(typeof value))) {
    return null;
  }
  const values = pairs.map(([key, value]): [string, string] => [key, String(value)]);
  // Node refuses these when it starts the server, with an error that quotes the value.
  const own = typeof raw.cwd === "string" ? raw.cwd : "";
  const texts = [raw.command, ...args, ...values.flat(), own];
  if (texts.some((text) => text.includes("\0"))) return null;
  const cwd = own && !own.includes("${") ? path.resolve(folder ?? "", own) : folder;
  const config: McpServerConfig = {
    name: serverName(name),
    command: fromFolder(raw.command, cwd, true),
    args: args.map((arg) => fromFolder(arg, cwd)),
    ...(values.length && { env: Object.fromEntries(values) }),
    ...(cwd && { cwd }),
  };
  return { config, blocked: blockedReason(raw, config) };
}

/** Each group of servers in a file, and the project folder it is for, if any. */
function serverGroups(place: ConfigPlace, raw: Raw): { servers: Raw; folder?: string }[] {
  const groups: { servers: unknown; folder?: string }[] = [];
  if (place.kind === "vscode") groups.push({ servers: raw.servers });
  else if (place.kind === "project") {
    groups.push({ servers: raw.mcpServers, folder: path.dirname(place.file) });
  } else groups.push({ servers: raw.mcpServers });
  if (place.kind === "claude-code" && isRecord(raw.projects)) {
    for (const [folder, project] of Object.entries(raw.projects)) {
      if (isRecord(project)) groups.push({ servers: project.mcpServers, folder });
    }
  }
  return groups.filter((group): group is { servers: Raw; folder?: string } =>
    isRecord(group.servers),
  );
}

/** What makes two servers the same one: how and where they start, whatever they are called. */
export function launchKey({ command, args, env = {}, cwd = "" }: McpServerConfig): string {
  const variables = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([command, args, variables, cwd]);
}

/**
 * The stdio MCP servers set up in Claude Desktop, Claude Code and VS Code on this machine. Only
 * reads their files: nothing is started. A server several files share is listed once.
 */
export async function findMcpServers(options: FindOptions): Promise<FoundServer[]> {
  const places = [
    ...configPlaces(options),
    ...(await storePlaces(options)),
    ...projectPlaces(options.roots),
  ];
  const configs = await Promise.all(places.map((place) => readConfig(place.file)));
  const found = new Map<string, FoundServer>();
  places.forEach((place, index) => {
    const raw = configs[index];
    if (!raw) return;
    for (const { servers, folder } of serverGroups(place, raw)) {
      const inFolder = place.kind === "claude-code" && folder;
      const label = inFolder ? `${place.label} in ${path.basename(folder)}` : place.label;
      for (const [name, entry] of Object.entries(servers)) {
        const server = toServer(name, entry, folder);
        if (!server) continue;
        const id = createHmac("sha256", ID_KEY)
          .update(JSON.stringify([server.config.name, launchKey(server.config), server.blocked]))
          .digest("base64url");
        const known = found.get(id) ?? { id, ...server, from: [] };
        if (!known.from.some((from) => from.label === label && from.file === place.file)) {
          known.from.push({ label, file: place.file });
        }
        found.set(id, known);
      }
    }
  });
  return [...found.values()];
}
