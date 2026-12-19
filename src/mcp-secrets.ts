import path from "node:path";
import type { McpServerConfig } from "./types.ts";

/** Stands in for a part of a command that isn't shown. */
export const HIDDEN = "•••";

/** Shorter values, such as "1" or "on", are ordinary words that would garble a message. */
const MIN_SECRET = 4;

/** Flags whose value is, or may be, a password or token. */
const SECRET_FLAG = /key|token|secret|pass|pwd|auth|cred|bearer|header|cookie|session|^-[pkuH]$/i;
const FLAG = /^(?:--[a-z][a-z-]{0,39}|-[A-Za-z]{1,2})$/;
const PATH_START = /^(?:[A-Za-z]:[\\/]|\\\\|~?[\\/]|\.{1,2}(?:[\\/]|$))/;

/** A long run of letters and digits together, as in a token. */
const looksRandom = (part: string) =>
  part.length >= 16 && /[A-Za-z]/.test(part) && /\d/.test(part) && !/\s/.test(part);

function isPlainPath(text: string): boolean {
  return PATH_START.test(text) && !/[?=&]/.test(text) && !text.split(/[\\/]/).some(looksRandom);
}

/** A package, module, file or subcommand name: short lowercase words, with an optional version. */
function isPlainName(text: string): boolean {
  const [, name = "", version] = text.match(/^(@?[^@]+)(?:@([^@]+))?$/) ?? [];
  if (version !== undefined && !/^(?:[a-z]{1,12}|[\^~]?v?\d{1,4}(?:\.\d{1,4}){0,2})$/.test(version))
    return false;
  if (/^[a-z]{1,24}$/.test(name)) return true;
  const words = name.replace(/^@/, "").split(/[-._/]/);
  return words.length > 1 && words.every((word) => /^[a-z]{1,24}\d{0,2}$/.test(word));
}

function shownUrl(text: string): string | null {
  if (!/^https?:\/\//i.test(text) || !URL.canParse(text)) return null;
  const url = new URL(text);
  const rest = url.username || url.password || url.search || url.hash || url.pathname !== "/";
  return `${url.protocol}//${url.host}${rest ? `/${HIDDEN}` : ""}`;
}

/** One value as it may be shown: whole if it is plainly not a secret, otherwise hidden. */
function shownValue(text: string): string {
  const plain =
    isPlainPath(text) ||
    isPlainName(text) ||
    /^\d{1,5}$/.test(text) ||
    // A variable's name, as in `docker run -e GITHUB_TOKEN`.
    /^[A-Z]+(?:_[A-Z]+)+$/.test(text);
  return plain ? text : (shownUrl(text) ?? HIDDEN);
}

const envValues = (server: McpServerConfig) =>
  Object.values(server.env ?? {}).filter((value) => value.length >= MIN_SECRET);

/**
 * A server's arguments as the page may show them. An argument can hold a token as easily as a
 * variable can, so only what is plainly a flag, path, package, port or host is shown.
 */
export function shownArgs(server: McpServerConfig): string[] {
  const secrets = envValues(server);
  return server.args.map((arg, index) => {
    if (secrets.some((secret) => arg.includes(secret))) return HIDDEN;
    if (FLAG.test(arg)) return arg;
    const before = server.args[index - 1] ?? "";
    if (before.startsWith("-") && SECRET_FLAG.test(before)) return HIDDEN;
    const [, name, value = ""] = arg.match(/^([^=\s]+)=([\s\S]*)$/) ?? [];
    if (name && FLAG.test(name)) {
      return `${name}=${SECRET_FLAG.test(name) ? HIDDEN : shownValue(value)}`;
    }
    if (name && /^[A-Z]+(?:_[A-Z]+)*$/.test(name)) return `${name}=${HIDDEN}`;
    return shownValue(arg);
  });
}

/** A server's program as the page may show it, without any arguments written into it. */
export function shownCommand(server: McpServerConfig): string {
  const [program = ""] = server.command.split(/\s+(?=-)/);
  const hidden =
    envValues(server).some((secret) => program.includes(secret)) ||
    (/\s/.test(program) && !path.win32.isAbsolute(program)) ||
    program.split(/[\\/]/).some(looksRandom);
  if (hidden) return HIDDEN;
  return program === server.command ? program : `${program} ${HIDDEN}`;
}

/** `message` without the server's variables or hidden arguments, which a server may echo back. */
export function scrubbed(message: string, server: McpServerConfig): string {
  const shown = shownArgs(server);
  const args = server.args.flatMap((arg, index) =>
    shown[index] === arg ? [] : [arg, arg.slice(arg.indexOf("=") + 1)],
  );
  if (shownCommand(server) !== server.command) args.push(server.command);
  const secrets = [...envValues(server), ...args.filter((arg) => arg.length >= MIN_SECRET)].sort(
    (a, b) => b.length - a.length,
  );
  let result = message;
  for (const secret of secrets) result = result.replaceAll(secret, HIDDEN);
  return result;
}
