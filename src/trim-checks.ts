/**
 * Keeps the output of a repo's check commands short in an agent's context, where every later step
 * reads it again. Autopilot runs the checks itself afterwards, so the agent needs only the end,
 * where test runners print failures and their summary.
 *
 * On Claude Code this file is a PreToolUse hook on Bash, passed for one run only (see
 * unattendedSettings), that rewrites `npm test` to `set -o pipefail; npm test 2>&1 | tail -n 100`.
 * It gives no permission decision, so Claude Code's own rules still judge the rewritten command.
 * Whatever it can't judge, a failure of its own included, leaves the command as it was.
 *
 * Claude Code starts it for every Bash command, so it imports nothing beyond Node.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const KEPT_LINES = 100;

/**
 * Codex's budget for each tool output it keeps, in place of its models' 10,000. It applies to every
 * tool, not only checks, and a cut output keeps its start and its end, half the budget each. So
 * 4,000 leaves the last 2,000 tokens, about the 8,000 characters of a failing check a fix round
 * sends (MAX_OUTPUT_IN_PROMPT in autopilot.ts), and still fits a file read of some 300 lines.
 */
const CODEX_OUTPUT_TOKENS = 4_000;

/** Seconds the hook may take before Claude Code gives up on it and runs the command as it was. */
const HOOK_TIMEOUT_S = 10;

/** Where the app orchestrator's setup agent lists the checks of the app it sets up. */
export const APP_FILE = path.join(".switchboard", "app.json");

/**
 * The settings an agent run no one reads gets, in the form model-backends takes them. `checks` are
 * the repo's configured check commands.
 */
export function unattendedSettings(checks: string[], folder: string) {
  const hook = {
    type: "command",
    // With `args`, Claude Code starts the program itself rather than through a shell, so a path
    // with spaces needs no quotes on any system.
    command: process.execPath,
    args: [import.meta.filename, JSON.stringify(checks), path.join(folder, APP_FILE)],
    timeout: HOOK_TIMEOUT_S,
  };
  return {
    claude: { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [hook] }] } },
    codex: { tool_output_token_limit: CODEX_OUTPUT_TOKENS },
  };
}

/**
 * Shell words that aren't programs: syntax, and builtins that change the shell they run in. In a
 * pipe they would run in a shell of their own, and the change would be lost.
 */
const SHELL_WORDS = new Set(
  (
    "if then elif else fi for while until do done case esac in select function time coproc repeat " +
    ". source eval exec exit return break continue export declare typeset local readonly unset set " +
    "shopt setopt unsetopt alias unalias hash cd chdir pushd popd dirs trap umask ulimit wait read " +
    "let shift enable builtin command noglob nocorrect bg fg jobs disown autoload"
  ).split(" "),
);

/** Control characters but for tabs, line breaks among them. */
const CONTROL = /(?!\t)\p{Cc}/u;

interface Part {
  text: string;
  /** Where the part's text ends in the command. */
  end: number;
}

/**
 * The commands in a chain joined by `&&` or `;`, or null for anything else: a pipe, a redirect, a
 * background job, a group, a comment, an escape, an expansion, more than one line, or quotes that
 * don't close.
 */
function chain(command: string): Part[] | null {
  const parts: Part[] = [];
  let start = 0;
  const add = (end: number) => {
    const text = command.slice(start, end).trim();
    if (text) parts.push({ text, end: start + command.slice(start, end).trimEnd().length });
    return Boolean(text);
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i] as string;
    if (CONTROL.test(char) || "|<>()$`\\#".includes(char)) return null;
    if (char === "'" || char === '"') {
      const close = command.indexOf(char, i + 1);
      const quoted = command.slice(i + 1, close);
      if (close < 0 || CONTROL.test(quoted)) return null;
      // In double quotes the shell still expands, and \" doesn't close them.
      if (char === '"' && (/[$`]/.test(quoted) || quoted.endsWith("\\"))) return null;
      i = close;
    } else if (char === ";" || char === "&") {
      if (char === "&" && command[i + 1] !== "&") return null;
      if (!add(i)) return null;
      if (char === "&") i += 1;
      start = i + 1;
    }
  }
  return add(command.length) ? parts : null;
}

const isCd = (text: string) => /^cd\s/.test(text);

/** Whether a command runs a program, so nothing but its output is different in a pipe. */
function isProgram(text: string): boolean {
  const word = /^(?:\w+=[^\s'"]*\s+)*([\w./@+-]+)(?=\s|$)/.exec(text)?.[1];
  return word !== undefined && !SHELL_WORDS.has(word);
}

/** The programs the configured checks run. A check that does anything else is left out. */
function checkPrograms(checks: string[]): Set<string> {
  const programs = new Set<string>();
  for (const check of checks) {
    const run = (chain(check) ?? []).map((part) => part.text).filter((text) => !isCd(text));
    if (run.every(isProgram)) for (const text of run) programs.add(text);
  }
  return programs;
}

/**
 * The command with each check in it cut to the last lines of its output, or null to leave it as it
 * is. Only a command made up of nothing but the configured checks, word for word, and `cd` is
 * changed. `cd` stays outside the pipes, so it still moves the agent's shell, and pipefail keeps
 * each check's own exit code, so `&&` and the agent see a failure as before.
 */
export function trimChecks(command: string, checks: string[]): string | null {
  const parts = chain(command);
  const programs = checkPrograms(checks);
  if (!parts?.some(({ text }) => programs.has(text))) return null;
  if (!parts.every(({ text }) => programs.has(text) || isCd(text))) return null;
  let trimmed = "";
  let from = 0;
  for (const { text, end } of parts) {
    trimmed += command.slice(from, end);
    if (programs.has(text)) trimmed += ` 2>&1 | tail -n ${KEPT_LINES}`;
    from = end;
  }
  return `set -o pipefail; ${trimmed}${command.slice(from)}`;
}

/** What the hook prints for a tool call, or null to leave the call as it is. */
export function hookReply(input: unknown, checks: string[]): object | null {
  const { tool_name, tool_input } = input as { tool_name?: unknown; tool_input?: unknown };
  const { command } = (tool_input ?? {}) as { command?: unknown };
  if (tool_name !== "Bash" || typeof command !== "string") return null;
  const trimmed = trimChecks(command, checks);
  if (trimmed === null) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      // No permissionDecision: an "allow" would skip a prompt the command would otherwise get.
      updatedInput: { ...(tool_input as object), command: trimmed },
      additionalContext: `Only the last ${KEPT_LINES} lines of each check's output are shown. To read more, send it to a file outside the repo.`,
    },
  };
}

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];

/** The checks in an app's file, read each time since the setup agent writes it as it works. */
function appChecks(file: string): string[] {
  try {
    return strings((JSON.parse(readFileSync(file, "utf8")) as { checks?: unknown } | null)?.checks);
  } catch {
    return [];
  }
}

if (import.meta.main) {
  try {
    const [configured = "[]", appFile = ""] = process.argv.slice(2);
    const checks = [...strings(JSON.parse(configured)), ...appChecks(appFile)];
    const reply = hookReply(JSON.parse(readFileSync(0, "utf8")), checks);
    if (reply) process.stdout.write(JSON.stringify(reply));
  } catch {
    // Printing nothing runs the command as it was.
  }
}
