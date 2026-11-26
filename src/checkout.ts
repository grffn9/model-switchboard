import { execFileSync } from "node:child_process";
import path from "node:path";

type Env = Record<string, string | undefined>;
/** Runs git in a folder and returns what it prints. Throws if git is missing or fails. */
export type GitRunner = (args: string[], cwd: string, env: Env) => string;

const runGit: GitRunner = (args, cwd, env) =>
  execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
    windowsHide: true,
  });

/**
 * The main checkout of the git repo `dir` is in, so a git worktree (such as one under
 * .claude/worktrees) resolves sibling paths like ".." from where the repo really lives.
 * Without git, outside a repo, or in a bare repo, it is `dir` itself.
 */
export function mainCheckoutRoot(dir: string, run: GitRunner = runGit, env: Env = process.env) {
  let commonDir: string;
  try {
    commonDir = run(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir, env).trim();
  } catch {
    return dir;
  }
  // The main checkout keeps its git data in a .git folder at its root, shared by its worktrees.
  if (!commonDir || path.basename(commonDir) !== ".git") return dir;
  return path.dirname(path.resolve(commonDir));
}
