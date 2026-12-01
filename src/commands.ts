import { execFile, spawn } from "node:child_process";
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
 * Runs check commands through the system shell (cmd.exe on Windows, sh elsewhere), so a command
 * such as `npm test` works as typed on every OS. The checks run code an agent wrote, so they get
 * no API keys or GitHub tokens.
 */
export function shellCheck(env: Env, timeoutMs = CHECK_TIMEOUT_MS): RunCheck {
  return (command, cwd, signal) =>
    new Promise((resolve) => {
      let output = "";
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT);
      };
      const child = spawn(command, {
        cwd,
        env: withoutSecrets(env),
        shell: true,
        signal,
        timeout: timeoutMs,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      child.on("error", (error) => {
        resolve({ ok: false, code: null, output: `${output}\n${error.message}`.trim() });
      });
      child.on("close", (code) => resolve({ ok: code === 0, code, output }));
    });
}
