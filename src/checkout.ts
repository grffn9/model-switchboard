import { execFile, execFileSync } from "node:child_process";
import path from "node:path";

type Env = Record<string, string | undefined>;
/**
 * Runs git in a folder and returns what it prints. Throws if git is missing or fails, with
 * `status` set to git's exit code when it ran, and `code` "ETIMEDOUT" when it ran out of time.
 */
export type GitRunner = (args: string[], cwd: string, env: Env) => string;
/** A GitRunner that waits for git without holding up anything else. */
export type AsyncGitRunner = (args: string[], cwd: string, env: Env) => Promise<string>;

// Long enough for a busy machine, where git can take seconds to start; only a hung git waits it out.
const GIT_TIMEOUT_MS = 30_000;

const GIT_OPTIONS = {
  encoding: "utf8",
  timeout: GIT_TIMEOUT_MS,
  windowsHide: true,
} as const;

const runGit: GitRunner = (args, cwd, env) =>
  execFileSync("git", args, { ...GIT_OPTIONS, cwd, env, stdio: ["ignore", "pipe", "ignore"] });

const runGitAsync: AsyncGitRunner = (args, cwd, env) =>
  new Promise((resolve, reject) => {
    const child = execFile("git", args, { ...GIT_OPTIONS, cwd, env }, (error, stdout) => {
      if (!error) return resolve(stdout);
      // execFile puts the exit code in `code` and marks its own timeout as `killed`: given the
      // shape execFileSync throws, both runners' errors read the same.
      const { code, killed } = error as { code?: unknown; killed?: boolean };
      reject(
        Object.assign(error, {
          status: typeof code === "number" ? code : null,
          code: killed ? "ETIMEDOUT" : typeof code === "number" ? undefined : code,
        }),
      );
    });
    child.stdin?.end();
  });

const COMMON_DIR = ["rev-parse", "--path-format=absolute", "--git-common-dir"];

/**
 * The main checkout of the git repo `dir` is in, so a git worktree (such as one under
 * .claude/worktrees) resolves sibling paths like ".." from where the repo really lives.
 * Without git, outside a repo, or in a bare repo, it is `dir` itself. Throws if git ran but
 * gave no answer, as when it times out, since guessing `dir` would be wrong in a worktree.
 * It waits for git, so a request path uses findMainCheckoutRoot instead.
 */
export function mainCheckoutRoot(dir: string, run: GitRunner = runGit, env: Env = process.env) {
  let commonDir: string;
  try {
    commonDir = run(COMMON_DIR, dir, env);
  } catch (error) {
    return noAnswer(dir, error);
  }
  return rootFrom(dir, commonDir);
}

/** mainCheckoutRoot, without blocking anything else while git works. */
export async function findMainCheckoutRoot(
  dir: string,
  run: AsyncGitRunner = runGitAsync,
  env: Env = process.env,
): Promise<string> {
  let commonDir: string;
  try {
    commonDir = await run(COMMON_DIR, dir, env);
  } catch (error) {
    return noAnswer(dir, error);
  }
  return rootFrom(dir, commonDir);
}

function rootFrom(dir: string, output: string): string {
  const commonDir = output.trim();
  // The main checkout keeps its git data in a .git folder at its root, shared by its worktrees.
  if (!commonDir || path.basename(commonDir) !== ".git") return dir;
  return path.dirname(path.resolve(commonDir));
}

/** `dir`, when a failed git call still tells us there is no repo to find. Otherwise throws. */
function noAnswer(dir: string, error: unknown): string {
  if (gitAnswered(error)) return dir;
  const why =
    (error as { code?: unknown }).code === "ETIMEDOUT" ? "didn't answer in time" : "failed";
  throw new Error(`git ${why} when asked which repo ${dir} is in`, { cause: error });
}

/**
 * Whether a failed git call still tells us there is no repo to find: git isn't installed, or it
 * ran and exited with an error, as it does outside a repo. A timeout or a kill has no exit code.
 */
function gitAnswered(error: unknown): boolean {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  return code === "ENOENT" || typeof status === "number";
}
