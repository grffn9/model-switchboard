import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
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
    child.stdin?.end(input ?? "");
  });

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
 * Ends a check's shell and everything it started, such as npm and the test runner under it, so
 * nothing keeps changing the worktree or holding the output open. On Windows `taskkill /T` walks
 * the tree; elsewhere the shell leads its own process group, which is signalled as a whole.
 */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Already gone.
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
 * after `graceMs`, and the check resolves once it has stopped.
 */
export function shellCheck(env: Env, timeoutMs = CHECK_TIMEOUT_MS, graceMs = 5_000): RunCheck {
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
      const finish = (outcome: CheckOutcome) => {
        for (const timer of timers) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const end = (why: string) => {
        if (stopped) return;
        stopped = why;
        killTree(child, "SIGTERM");
        timers.push(setTimeout(() => killTree(child, "SIGKILL"), graceMs));
        // A process that can't be ended still can't hold the build up for good.
        timers.push(
          setTimeout(() => {
            const note = `${why}, and it didn't stop.`;
            finish({ ok: false, code: null, output: `${output}\n${note}`.trim() });
          }, graceMs * 3),
        );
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
        if (stopped) finish({ ok: false, code: null, output: `${output}\n${stopped}.`.trim() });
        else finish({ ok: code === 0, code, output });
      });
    });
}
