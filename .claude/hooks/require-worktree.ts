/**
 * Claude Code PreToolUse hook: agent work in this repo happens in a git worktree, never in the
 * main checkout. Blocks file edits and `git commit` that would land in the main checkout, by
 * exiting 2 with the reason on stderr. Anything it can't judge (bad input, no git, files outside
 * this repo) is allowed, so a broken hook never stalls a session.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type HookInput = {
  cwd?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
};

type GitDirs = { gitDir: string; commonDir: string };

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
/** git's global options that take their value as the next word. */
const VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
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

function unquote(word: string): string {
  return word.replace(/^(['"])(.*)\1$/, "$2");
}

/** The folder a `git commit` in this shell command runs in, or undefined if it has none. */
export function gitCommitDir(command: string, cwd: string): string | undefined {
  for (const segment of command.split(/&&|\|\||[;|&\n()]/)) {
    const words = segment.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    if (!/(^|[\\/])git(\.exe)?$/i.test(words[0] ?? "")) continue;
    let dir = cwd;
    for (let i = 1; i < words.length; i++) {
      const word = unquote(words[i] ?? "");
      if (!word.startsWith("-")) {
        if (word === "commit") return dir;
        break;
      }
      if (VALUE_OPTIONS.has(word)) {
        const value = unquote(words[++i] ?? "");
        if (word === "-C") dir = path.resolve(dir, value);
      }
    }
  }
  return undefined;
}

/** Why this tool call must not run, or undefined to let it through. */
export function blockReason(input: HookInput): string | undefined {
  if (typeof input.cwd !== "string" || typeof input.tool_name !== "string") return undefined;
  const cwd = input.cwd;
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;

  let dir: string | undefined;
  let action: string;
  if (FILE_TOOLS.has(input.tool_name)) {
    const target = toolInput.file_path ?? toolInput.notebook_path;
    if (typeof target !== "string" || !target) return undefined;
    dir = existingDir(path.resolve(cwd, target));
    action = `${input.tool_name} on ${target}`;
  } else if (input.tool_name === "Bash" && typeof toolInput.command === "string") {
    dir = gitCommitDir(toolInput.command, cwd);
    action = "git commit";
  } else {
    return undefined;
  }
  if (!dir) return undefined;

  const project = gitDirs(cwd);
  const target = gitDirs(dir);
  if (!project || !target || !samePath(project.commonDir, target.commonDir)) return undefined;
  if (!samePath(target.gitDir, target.commonDir)) return undefined;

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
