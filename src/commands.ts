import { execFile, spawn } from "node:child_process";
import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { withoutSecrets } from "model-backends";
import { holdInJob } from "./job.ts";
import type { Job } from "./job.ts";

type Env = Record<string, string | undefined>;

/** The most of a check's output kept: its end, where the failure usually is. */
const MAX_OUTPUT = 20_000;
const CHECK_TIMEOUT_MS = 30 * 60_000;
/** How long a program may run when its caller sets no limit. */
export const EXEC_TIMEOUT_MS = 5 * 60_000;
/** How long ending a timed-out program's whole tree on Windows may take before only it is ended. */
const EXEC_KILL_MS = 3_000;

export interface ExecOptions {
  cwd: string;
  /** Written to the command's stdin, such as a pull request body. */
  input?: string;
  env?: Env;
  /** How long it may run before it is ended and fails: five minutes unless given. */
  timeoutMs?: number;
  /** Takes secrets out of what it printed, before that is shortened for the error it fails with. */
  clean?: (text: string) => string;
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

/** The git command in `args`, such as "worktree", after any `-c name=value` settings before it. */
function gitCommand(args: string[]): string {
  let at = 0;
  while (args[at] === "-c") at += 2;
  return args[at] ?? "";
}

export const execText: Exec = (
  file,
  args,
  { cwd, input, env, timeoutMs = EXEC_TIMEOUT_MS, clean = (text) => text },
) =>
  new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile(
      file,
      args,
      {
        cwd,
        env,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        if (!error) return resolve(stdout);
        const output = clean((stderr || stdout || error.message).trim());
        const why = timedOut
          ? `timed out after ${duration(timeoutMs)}`
          : `failed: ${lastLines(output)}`;
        const command = file === "git" ? gitCommand(args) : (args[0] ?? "");
        reject(new ExecError(`${file} ${command} ${why}`, output));
      },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      const end = () => {
        child.kill();
        // Something it started may still hold these open, which would keep the call from ending.
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      if (process.platform !== "win32") return end();
      // On Windows the program can be a shim that runs the real one, as some installers put gh on
      // the PATH, so its tree is ended first, while it can still be walked from the shim.
      const slow = setTimeout(end, EXEC_KILL_MS);
      void killTree(child, "SIGKILL").then(() => {
        clearTimeout(slow);
        end();
      });
    }, timeoutMs);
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
    if (file !== "git" || !SHARED.has(gitCommand(args))) return exec(file, args, options);
    const mine = last.then(() => exec(file, args, options));
    last = mine.catch(() => {});
    return mine;
  };
}

/**
 * Runs commands with `clean` applied to whatever gh or git would publish: a title, a body or a
 * commit message. An agent writes most of those, and can quote a secret it was given. What a
 * failed command printed is cleaned too, since a repo's hooks can print anything.
 */
export function cleaningPosts(clean: (text: string) => string, exec: Exec): Exec {
  return (file, args, options) => {
    const commits = file === "git" && args[0] === "commit";
    if (file !== "gh" && !commits) return exec(file, args, { ...options, clean });
    const flag = commits ? "-m" : "--title";
    return exec(
      file,
      args.map((arg, index) => (args[index - 1] === flag ? clean(arg) : arg)),
      { ...options, clean, ...(options.input !== undefined && { input: clean(options.input) }) },
    );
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

/** Runs checks with `clean` applied to what they print, the end of which may be posted. */
export function cleaningOutput(clean: (text: string) => string, runCheck: RunCheck): RunCheck {
  return async (...given) => {
    const outcome = await runCheck(...given);
    return { ...outcome, output: clean(outcome.output) };
  };
}

/**
 * Ends a check's shell and everything it started, resolving once the signal has been sent. It
 * never rejects: a tree that is already gone has nothing left to end.
 */
export type KillTree = (child: ChildProcess, signal: NodeJS.Signals) => Promise<void>;

/** The job each running check's shell is held in on Windows, where it could be made. */
const jobs = new WeakMap<ChildProcess, Job>();

/**
 * Ends a check's shell and everything it started, such as npm and the test runner under it, so
 * nothing keeps changing the worktree or holding the output open. On Windows the check's job is
 * ended, which reaches a process whose parent has already exited. Without a job, `taskkill /T`
 * walks the tree by parent pid, which can't reach such a process, and the signal counts as sent
 * once taskkill has finished, which on a busy machine can take seconds of its own. Elsewhere the
 * shell leads its own process group, which is signalled as a whole at once.
 */
export const killTree: KillTree = async (child, signal) => {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    if (await jobs.get(child)?.end()) return;
    const args = ["/pid", String(child.pid), "/T", "/F"];
    return new Promise((resolve) => {
      execFile("taskkill", args, { windowsHide: true }, () => resolve());
    });
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
};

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
 * Whether any process the check started is still running: in its group on macOS and Linux, or in
 * its job on Windows. Without a job Windows can't say, so the answer is no.
 */
async function stillRunning(child: ChildProcess): Promise<boolean> {
  if (child.pid === undefined) return false;
  if (process.platform === "win32") return (await jobs.get(child)?.running()) ?? false;
  try {
    process.kill(-child.pid, 0);
    return !onlyEnded(child.pid);
  } catch (error) {
    // EPERM: it exists but belongs to someone else, which still counts as running.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * On Windows the shell waits for a line on its stdin before it runs the command, so that it can
 * be put in a job first: a process started before that wouldn't be in it. The line is read into a
 * variable, which is cleared again so the command doesn't see it. `&` binds loosest in cmd, so
 * the command runs as typed, `&&`, `||` and pipes included.
 */
function gated(command: string): string {
  return `set /p SWITCHBOARD_GO=& set SWITCHBOARD_GO=& ${command}`;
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
 * tree was told to stop. On Windows the check's processes are held in a job, so one whose parent
 * has exited is still ended; where no job could be made, taskkill ends the tree instead, and the
 * grace periods count once it has finished, which a busy machine slows, so the report comes
 * within six grace periods.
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
      const windows = process.platform === "win32";
      const child = spawn(windows ? gated(command) : command, {
        cwd,
        env: withoutSecrets(env),
        shell: true,
        // Its own process group, so the whole tree can be ended. Windows has no groups to make,
        // and holds the tree in a job instead.
        detached: !windows,
        windowsHide: true,
        stdio: [windows ? "pipe" : "ignore", "pipe", "pipe"],
      }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
      let done = false;
      const finish = (outcome: CheckOutcome) => {
        if (done) return;
        done = true;
        for (const timer of timers) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        // Letting the job go ends anything still in it, such as a process that couldn't be ended
        // in time.
        jobs.get(child)?.close();
        jobs.delete(child);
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
      if (windows && child.pid !== undefined) {
        const job = holdInJob(child.pid, process.env);
        jobs.set(child, job);
        // The shell runs the command once it reads this line, whether or not the job was made:
        // without one, taskkill ends the tree as it did before. A check stopped by then is ended
        // before the command starts.
        void job.ready.then(() => {
          if (!stopped) child.stdin?.end("go\r\n");
        });
      }
      // Nothing reads the shell's stdin once the command runs, and it may have closed by then.
      child.stdin?.on("error", () => {});
      timers.push(setTimeout(() => end(`Timed out after ${duration(timeoutMs)}`), timeoutMs));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      child.on("error", (error) => {
        finish({ ok: false, code: null, output: `${output}\n${error.message}`.trim() });
      });
      child.on("close", async (code) => {
        const outcome = stopped
          ? { ok: false, code: null, output: `${output}\n${stopped}.`.trim() }
          : { ok: code === 0, code, output };
        if (!(await stillRunning(child))) return finish(outcome);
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
        const wait = async () => {
          if (done) return;
          if (!(await stillRunning(child))) finish(ended);
          else timers.push(setTimeout(() => void wait(), 50));
        };
        void wait();
      });
    });
}
