import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { withoutSecrets } from "model-backends";

type Env = Record<string, string | undefined>;

/** The most of a check's output kept: its end, where the failure usually is. */
const MAX_OUTPUT = 20_000;
const CHECK_TIMEOUT_MS = 30 * 60_000;

export interface ExecOptions {
  cwd: string;
  /** Written to the command's stdin, such as a pull request body. */
  input?: string;
  env?: Env;
  timeoutMs?: number;
}

/** Runs a program, such as git or gh, with arguments and no shell, and returns what it prints. */
export type Exec = (file: string, args: string[], options: ExecOptions) => Promise<string>;

export class ExecError extends Error {
  /** What the command printed to stderr, or stdout when stderr was empty. */
  readonly output: string;

  constructor(message: string, output: string) {
    super(message);
    this.name = "ExecError";
    this.output = output;
  }
}

function lastLines(text: string, count = 3): string {
  return text.trim().split(/\r?\n/).slice(-count).join(" ").slice(-500);
}

export const execText: Exec = (file, args, { cwd, input, env, timeoutMs = 5 * 60_000 }) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        env,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const output = (stderr || stdout || error.message).trim();
        reject(new ExecError(`${file} ${args[0] ?? ""} failed: ${lastLines(output)}`, output));
      },
    );
    // A program that ends without reading its input, such as a git command that doesn't read
    // stdin, closes the pipe under the write. That EPIPE (or the like) says nothing the program's
    // own exit code and output don't, and unhandled it would end the whole process.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });

/** The git commands that lock what every worktree of a repo shares: its refs or worktree list. */
const SHARED = new Set(["fetch", "push", "worktree"]);

/**
 * Runs git commands that would get in each other's way one after another, and everything else as
 * it comes: two fetches at once in one repo, such as for two builds, can fail.
 */
export function gitInTurn(exec: Exec): Exec {
  let last: Promise<unknown> = Promise.resolve();
  return (file, args, options) => {
    if (file !== "git" || !SHARED.has(args[0] ?? "")) return exec(file, args, options);
    const mine = last.then(() => exec(file, args, options));
    last = mine.catch(() => {});
    return mine;
  };
}

export interface CheckOutcome {
  ok: boolean;
  /** The exit code, or null when the command could not start or was stopped. */
  code: number | null;
  /** The end of what it printed, stdout and stderr together. */
  output: string;
}

/** Runs one of a repo's check commands, such as `npm test`, in a folder. */
export type RunCheck = (command: string, cwd: string, signal: AbortSignal) => Promise<CheckOutcome>;

/**
 * Ends a check's shell and everything it started, resolving once the signal has been sent. It
 * never rejects: a tree that is already gone has nothing left to end.
 */
export type KillTree = (child: ChildProcess, signal: NodeJS.Signals) => Promise<void>;

/**
 * Ends a check's shell and everything it started, such as npm and the test runner under it, so
 * nothing keeps changing the worktree or holding the output open. On Windows `taskkill /T` walks
 * the tree, and the signal counts as sent once taskkill has finished, which on a busy machine
 * can take seconds of its own. Elsewhere the shell leads its own process group, which is
 * signalled as a whole at once.
 */
export const killTree: KillTree = (child, signal) =>
  new Promise((resolve) => {
    if (child.pid === undefined) return resolve();
    if (process.platform === "win32") {
      const args = ["/pid", String(child.pid), "/T", "/F"];
      execFile("taskkill", args, { windowsHide: true }, () => resolve());
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch {
      // Already gone.
    }
    resolve();
  });

/**
 * A process's group and whether it still runs, from Linux's `/proc/<pid>/stat`. One that has
 * ended but that its parent hasn't collected is listed there too, as Z or X.
 */
export function processStat(stat: string): { group: number; running: boolean } | null {
  // The second field is the program's name in brackets, which may hold spaces and brackets.
  const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (!state || !group || !Number.isInteger(Number(group))) return null;
  return { group: Number(group), running: !"ZX".includes(state) };
}

/**
 * Whether every process left in a group has ended and only waits to be collected, which no signal
 * hurries. Linux says; elsewhere such processes are collected at once, so the answer is no.
 */
function onlyEnded(group: number): boolean {
  if (process.platform !== "linux") return false;
  let found = false;
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: ReturnType<typeof processStat>;
      try {
        stat = processStat(readFileSync(`/proc/${entry}/stat`, "utf8"));
      } catch {
        // It has gone since it was listed.
        continue;
      }
      if (stat?.group !== group) continue;
      if (stat.running) return false;
      found = true;
    }
  } catch {
    return false;
  }
  return found;
}

/**
 * Whether any process of the check's group is still running. On Windows there is no group to
 * ask, and `taskkill /T` has already ended the tree by the time the shell closes.
 */
function groupAlive(child: ChildProcess): boolean {
  if (process.platform === "win32" || child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return !onlyEnded(child.pid);
  } catch (error) {
    // EPERM: it exists but belongs to someone else, which still counts as running.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function duration(ms: number): string {
  const [amount, unit] =
    ms < 120_000 ? [Math.round(ms / 1000), "second"] : [Math.round(ms / 60_000), "minute"];
  return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

/**
 * Runs check commands through the system shell (cmd.exe on Windows, sh elsewhere), so a command
 * such as `npm test` works as typed on every OS. The checks run code an agent wrote, so they get
 * no API keys or GitHub tokens. On a timeout or abort the whole process tree is ended, forcibly
 * after `graceMs`. The check resolves once every process it started has stopped, including any
 * left running after the shell exits, or reports that some didn't three grace periods after the
 * tree was told to stop. On Windows that is once taskkill has finished, which a busy machine
 * slows, so the report comes within six grace periods.
 */
export function shellCheck(
  env: Env,
  timeoutMs = CHECK_TIMEOUT_MS,
  graceMs = 5_000,
  kill: KillTree = killTree,
): RunCheck {
  return (command, cwd, signal) =>
    new Promise((resolve) => {
      let output = "";
      let stopped: string | null = null;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT);
      };
      const child = spawn(command, {
        cwd,
        env: withoutSecrets(env),
        shell: true,
        // Its own process group, so the whole tree can be ended. Windows has no groups to make.
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let done = false;
      const finish = (outcome: CheckOutcome) => {
        if (done) return;
        done = true;
        for (const timer of timers) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      /**
       * Ends the tree, forcibly after a grace period, and gives up with `note` after three. They
       * count from when the first signal was sent, since sending it can be slow too: on Windows
       * taskkill has to start and walk the tree.
       */
      const endAll = (note: string) => {
        let counting = false;
        const count = () => {
          if (done || counting) return;
          counting = true;
          timers.push(setTimeout(() => void kill(child, "SIGKILL"), graceMs));
          // A process that can't be ended still can't hold the build up for good.
          timers.push(
            setTimeout(() => {
              finish({ ok: false, code: null, output: `${output}\n${note}`.trim() });
            }, graceMs * 3),
          );
        };
        void kill(child, "SIGTERM").then(count);
        // Nor can a signal that never reports being sent.
        timers.push(setTimeout(count, graceMs * 3));
      };
      const end = (why: string) => {
        if (stopped) return;
        stopped = why;
        endAll(`${why}, and it didn't stop.`);
      };
      const onAbort = () => end("Stopped");
      timers.push(setTimeout(() => end(`Timed out after ${duration(timeoutMs)}`), timeoutMs));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      child.on("error", (error) => {
        finish({ ok: false, code: null, output: `${output}\n${error.message}`.trim() });
      });
      child.on("close", (code) => {
        const outcome = stopped
          ? { ok: false, code: null, output: `${output}\n${stopped}.`.trim() }
          : { ok: code === 0, code, output };
        if (!groupAlive(child)) return finish(outcome);
        // The shell is gone, but something it started isn't, such as a process that ignored the
        // first signal or that its own output no longer ties to the shell. It could go on
        // changing the worktree, so it is ended too, and the check waits for that.
        if (!stopped) {
          stopped = "It left processes running";
          endAll("It left processes running that didn't stop.");
        }
        const left = stopped === "It left processes running";
        const ended = left
          ? { ...outcome, output: `${output}\nIt left processes running, which were ended.`.trim() }
          : outcome;
        const wait = () => {
          if (!groupAlive(child)) finish(ended);
          else timers.push(setTimeout(wait, 50));
        };
        wait();
      });
    });
}
