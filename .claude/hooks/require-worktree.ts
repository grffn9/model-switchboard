/**
 * Claude Code PreToolUse hook: agent work in this repo happens in a git worktree, never in the
 * main checkout. Blocks file edits and `git commit` that would land in the main checkout, by
 * exiting 2 with the reason on stderr. Anything it can't judge (bad input, no git, files outside
 * this repo) is allowed, so a broken hook never stalls a session.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type HookInput = {
  cwd?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
};

type GitDirs = { gitDir: string; commonDir: string };
type Shell = "Bash" | "PowerShell";
/** One shell word without its quotes. It's dynamic if a variable or command fills part of it in. */
type Word = { text: string; dynamic: boolean };
/** Where a shell is: its folder (undefined if unknown) and the ones `pushd` saved. */
type Place = { dir: string | undefined; stack: (string | undefined)[] };

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SHELL_TOOLS = new Set<string>(["Bash", "PowerShell"] satisfies Shell[]);
/** Every tool the hook checks. The matcher in .claude/settings.json must list the same ones. */
export const HOOKED_TOOLS = [...FILE_TOOLS, ...SHELL_TOOLS];
const CD_COMMANDS = new Set(["cd", "chdir", "sl", "set-location"]);
const PUSHD_COMMANDS = new Set(["pushd", "push-location"]);
const POPD_COMMANDS = new Set(["popd", "pop-location"]);
/** Bash words that can come before a command. PowerShell's keywords put it in a `{` block. */
const BASH_KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{"]);
/** git's global options that take their value as the next word. */
const VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);
/**
 * The options of a command that runs another one. Single letters are short options, which can be
 * grouped (`-nu name`) or carry their value (`-uname`).
 */
type Wrapper = {
  /** Options that take a value. */
  values: Set<string>;
  /** Of those, the ones that set the folder the command runs in. */
  dir?: Set<string>;
  /** Options that move the command to a folder the hook can't know. */
  elsewhere?: Set<string>;
  /** Options that mean no command is run, as in `command -v git`. */
  noRun?: Set<string>;
};
const optionSet = (list: string) => new Set(list.split(" "));
const WRAPPERS = new Map<string, Wrapper>([
  ["env", { values: optionSet("u unset C chdir"), dir: optionSet("C chdir") }],
  ["time", { values: optionSet("f format o output"), noRun: optionSet("V version help") }],
  ["command", { values: new Set(), noRun: optionSet("v V") }],
  [
    "sudo",
    {
      values: optionSet(
        "a c C close-from D chdir g group h host p prompt r role R chroot t type " +
          "T command-timeout u user U other-user",
      ),
      dir: optionSet("D chdir"),
      elsewhere: optionSet("i login R chroot"),
      noRun: optionSet("e edit help K remove-timestamp l list v validate V version"),
    },
  ],
]);

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

function gitDirs(dir: string): GitDirs | undefined {
  try {
    const out = execFileSync(
      "git",
      ["-C", dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    const [gitDir, commonDir] = out.trim().split(/\r?\n/);
    return gitDir && commonDir ? { gitDir, commonDir } : undefined;
  } catch {
    return undefined;
  }
}

/** The closest folder that exists, so a new file in a new folder is judged by its repo. */
function existingDir(target: string): string {
  let dir = path.dirname(target);
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

/** A folder as the shell names it, or undefined when the hook can't work it out. */
function resolveDir(from: string | undefined, word: Word, shell: Shell): string | undefined {
  if (word.dynamic || !word.text || word.text === "-") return undefined;
  let target = word.text.replace(/^~(?=$|[\\/])/, () => os.homedir());
  // Git Bash writes C:\dev as /c/dev.
  if (shell === "Bash" && process.platform === "win32") {
    target = target.replace(/^\/([a-z])(?=$|\/)/i, "$1:/");
  }
  if (path.isAbsolute(target)) return path.resolve(target);
  return from === undefined ? undefined : path.resolve(from, target);
}

/** Where `cd` or `Set-Location` with these arguments goes. */
function cdDir(from: string | undefined, args: Word[], shell: Shell): string | undefined {
  const named = args.findIndex((arg) => /^-(literal)?path$/i.test(arg.text));
  const target =
    named >= 0 ? args[named + 1] : args.find((arg) => arg.text === "-" || !/^-/.test(arg.text));
  return target && resolveDir(from, target, shell);
}

/** The folder `git` with these arguments commits in, or undefined if it isn't a known commit. */
function commitDir(from: string | undefined, args: Word[], shell: Shell): string | undefined {
  let dir = from;
  for (let i = 0; i < args.length; i++) {
    const text = args[i]?.text ?? "";
    if (!text.startsWith("-")) return text === "commit" ? dir : undefined;
    if (VALUE_OPTIONS.has(text)) {
      const value = args[++i];
      if (text === "-C" && value) dir = resolveDir(dir, value, shell);
    }
  }
  return undefined;
}

/** The command a wrapper such as `env` or `sudo` runs, and its folder. No words if it runs none. */
function wrappedCommand(
  wrapper: Wrapper,
  from: string | undefined,
  args: Word[],
  shell: Shell,
): { dir: string | undefined; words: Word[] } {
  let dir = from;
  let elsewhere = false;
  let i = 0;
  while (args[i]?.text.startsWith("-")) {
    const { text, dynamic } = args[i++] as Word;
    if (text === "--") break;
    const long = /^--([^=]+)(?:=(.*))?$/s.exec(text);
    const names = long ? [long[1] ?? ""] : [...text.slice(1)];
    for (const [n, name] of names.entries()) {
      if (wrapper.noRun?.has(name)) return { dir, words: [] };
      if (wrapper.elsewhere?.has(name)) elsewhere = true;
      if (!wrapper.values.has(name)) continue;
      // The value is the rest of this word, or else the next word.
      const attached = long ? long[2] : text.slice(n + 2) || undefined;
      const value = attached === undefined ? args[i++] : { text: attached, dynamic };
      if (wrapper.dir?.has(name)) dir = value && resolveDir(from, value, shell);
      break;
    }
  }
  return { dir: elsewhere ? undefined : dir, words: args.slice(i) };
}

/** The script `bash` or `sh` with these arguments gets from `-c`, if it's literal. */
function inlineScript(args: Word[]): string | undefined {
  let hasScript = false;
  for (let i = 0; i < args.length; i++) {
    const { text, dynamic } = args[i] as Word;
    if (!/^[-+]/.test(text)) return hasScript && !dynamic ? text : undefined;
    if (/^-[a-zA-Z]*c/.test(text)) hasScript = true;
    // `-o` and `-O` take a value, also at the end of a group such as `-euo pipefail`.
    if (/^[-+][a-zA-Z]*[oO]$/.test(text) || /^--(rcfile|init-file)$/.test(text)) i++;
  }
  return undefined;
}

/** Drops heredoc bodies and PowerShell here-strings: they are text, not commands. */
function dropInlineText(command: string, shell: Shell): string {
  return shell === "Bash"
    ? command.replace(
        /(?<!<)<<-?[ \t]*\\?(['"]?)([\w-]+)\1([^\n]*)\n(?:[^\n]*\n)*?[ \t]*\2[ \t\r]*(?=\n|$)/g,
        "$3",
      )
    : command.replace(/@(['"])[ \t]*\r?\n(?:[^\n]*\n)*?\1@/g, "''");
}

/**
 * The folders the `git commit`s in this shell command run in, following each `cd` and `pushd`
 * before them. This reads just enough shell to find commands: quotes, escapes, comments,
 * subshells, and commands run through `env`, `time`, `command`, `sudo` or `bash -c`.
 * Commits in a folder it can't work out, such as after `cd $DIR`, are left out.
 */
export function gitCommitDirs(
  command: string,
  cwd: string | undefined,
  shell: Shell = "Bash",
): string[] {
  const isBash = shell === "Bash";
  const source = dropInlineText(command, shell);
  const escape = isBash ? "\\" : "`";
  const separators = isBash ? ";|&\n" : ";|&\n{}";
  const found: string[] = [];
  let at = 0;

  /** Notes the folder if this command is a commit, and moves `place` if it changes folder. */
  function run(command: Word[], place: Place): void {
    const start = isBash ? command.findIndex((w) => !BASH_KEYWORDS.has(w.text)) : 0;
    const words = command.slice(start);
    const first = words.findIndex((w) => !/^[A-Za-z_]\w*\+?=/.test(w.text));
    const name = words[first]?.text ?? "";
    const args = words.slice(first + 1);
    const builtin = isBash ? name : name.toLowerCase();
    const program = name
      .replace(/^.*[\\/]/, "")
      .replace(/\.exe$/i, "")
      .toLowerCase();
    const wrapper = WRAPPERS.get(program);

    if (program === "git") {
      const target = commitDir(place.dir, args, shell);
      if (target !== undefined) found.push(target);
    } else if (wrapper) {
      const inner = wrappedCommand(wrapper, place.dir, args, shell);
      // Bash's own `time` and `command` run a `cd` in this shell; the rest start a new process.
      const sameShell = isBash && (name === "time" || name === "command");
      run(inner.words, sameShell ? place : { dir: inner.dir, stack: [] });
    } else if (program === "bash" || program === "sh") {
      const script = inlineScript(args);
      if (script !== undefined) found.push(...gitCommitDirs(script, place.dir));
    } else if (CD_COMMANDS.has(builtin)) {
      place.dir = cdDir(place.dir, args, shell);
    } else if (PUSHD_COMMANDS.has(builtin)) {
      const from = place.dir;
      if (args.length) place.dir = cdDir(from, args, shell);
      // On its own, Bash's `pushd` swaps with the last saved folder; PowerShell's stays put.
      else if (isBash && place.stack.length) place.dir = place.stack.pop();
      place.stack.push(from);
    } else if (POPD_COMMANDS.has(builtin) && place.stack.length) {
      place.dir = place.stack.pop();
    }
  }

  /** Reads commands up to the closing parenthesis or the end, moving `place` along. */
  function walk(place: Place): void {
    let words: Word[] = [];
    let word: Word | undefined;

    const endWord = () => {
      if (word) words.push(word);
      word = undefined;
    };
    const endCommand = () => {
      endWord();
      run(words, place);
      words = [];
    };
    const nested = () => {
      // Parentheses are a subshell in Bash, but only grouping in PowerShell.
      walk(isBash ? { ...place, stack: [...place.stack] } : place);
    };

    while (at < source.length) {
      const char = source[at++] ?? "";
      if (char === ")") break;
      if (char === "(") {
        // `$(` is part of the word it sits in; a bare `(` starts a new command.
        if (!word?.text.endsWith("$")) endCommand();
        nested();
      } else if (separators.includes(char)) {
        endCommand();
      } else if (/\s/.test(char)) {
        endWord();
      } else if (char === "#" && !word) {
        while (at < source.length && source[at] !== "\n") at++;
      } else if (char === escape) {
        const next = source[at++] ?? "";
        if (next === "\r" && source[at] === "\n") at++;
        else if (next !== "\n") {
          word ??= { text: "", dynamic: false };
          // Keep the backslash of an unquoted Windows path, as in C:\dev.
          word.text += isBash && /\w/.test(next) ? char + next : next;
        }
      } else {
        word ??= { text: "", dynamic: false };
        if (char === "'") {
          const close = source.indexOf("'", at);
          const end = close < 0 ? source.length : close;
          word.text += source.slice(at, end);
          at = end + 1;
        } else if (char === '"') {
          while (at < source.length && source[at] !== '"') {
            const inner = source[at++] ?? "";
            if (inner === escape && /["$`\\]/.test(source[at] ?? "")) {
              word.text += source[at++];
            } else if (inner === "$" && source[at] === "(") {
              at++;
              word.dynamic = true;
              nested();
            } else {
              word.text += inner;
              if (inner === "$" || (isBash && inner === "`")) word.dynamic = true;
            }
          }
          at++;
        } else {
          word.text += char;
          if (char === "$" || (isBash && char === "`")) word.dynamic = true;
        }
      }
    }
    endCommand();
  }

  // A stray `)`, as in a Bash `case`, ends a walk early: carry on from there.
  const place: Place = { dir: cwd, stack: [] };
  while (at < source.length) walk(place);
  return found;
}

/** Why this tool call must not run, or undefined to let it through. */
export function blockReason(input: HookInput): string | undefined {
  if (typeof input.cwd !== "string" || typeof input.tool_name !== "string") return undefined;
  const cwd = input.cwd;
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;

  let dirs: string[];
  let action: string;
  if (FILE_TOOLS.has(input.tool_name)) {
    const target = toolInput.file_path ?? toolInput.notebook_path;
    if (typeof target !== "string" || !target) return undefined;
    dirs = [existingDir(path.resolve(cwd, target))];
    action = `${input.tool_name} on ${target}`;
  } else if (SHELL_TOOLS.has(input.tool_name) && typeof toolInput.command === "string") {
    dirs = gitCommitDirs(toolInput.command, cwd, input.tool_name as Shell);
    action = "git commit";
  } else {
    return undefined;
  }
  if (!dirs.length) return undefined;

  const project = gitDirs(cwd);
  if (!project) return undefined;
  const inMainCheckout = [...new Set(dirs)].some((dir) => {
    const target = gitDirs(dir);
    return (
      target &&
      samePath(project.commonDir, target.commonDir) &&
      samePath(target.gitDir, target.commonDir)
    );
  });
  if (!inMainCheckout) return undefined;

  return (
    `Blocked: ${action} would change the main checkout of this repo. ` +
    "Agent work here happens in a git worktree. Move into one with the EnterWorktree tool " +
    "(or start the session with a worktree), then retry there."
  );
}

if (import.meta.main) {
  try {
    const reason = blockReason(JSON.parse(readFileSync(0, "utf8")) as HookInput);
    if (reason) {
      process.stderr.write(`${reason}\n`);
      process.exitCode = 2;
    }
  } catch {
    // Unreadable input: allow rather than stall the session.
  }
}
