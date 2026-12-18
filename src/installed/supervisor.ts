import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * Keeps an installed dashboard running in the background: starts it, restarts it after a crash,
 * and moves it to a downloaded update, going back if the new version doesn't start.
 *
 * The installer copies this one file beside the versions, as supervisor.mts, where no update
 * replaces it. So it imports nothing but Node, and stays small.
 *
 *   node supervisor.mts run    Run the dashboard until told to stop. Started at login.
 *   node supervisor.mts open   Start it if it isn't running, then open it in the browser.
 *   node supervisor.mts stop   Stop it and wait until it has.
 */

/** The dashboard ends with this exit code when it has put an update in place. */
export const UPDATE_EXIT = 75;
export const LAUNCH_AGENT = "io.github.grffn9.model-switchboard";

const READY_MS = 2 * 60_000;
const STOP_MS = 30_000;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
/** A run this long means the crash before it is over, so the next one is retried quickly. */
const STEADY_MS = 5 * 60_000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Which version runs. Kept in current.json. */
export interface Current {
  version: string;
  /** The version before this one, to go back to. */
  previous: string | null;
  /** Just updated, and not yet seen to start. */
  pending: boolean;
  /** An update that didn't start. It is never installed again. */
  failed: string | null;
}

export function installPaths(root: string, platform: NodeJS.Platform = process.platform) {
  const { join } = platform === "win32" ? path.win32 : path.posix;
  const user = join(root, "user");
  const id = createHash("sha256").update(root.toLowerCase()).digest("hex").slice(0, 16);
  return {
    root,
    /** What is yours: .env, sessions, usage and settings. Updates and uninstalls leave it. */
    user,
    versions: join(root, "versions"),
    downloads: join(root, "downloads"),
    current: join(root, "current.json"),
    node: join(root, nodeName(platform)),
    supervisor: join(root, "supervisor.mts"),
    log: join(user, "logs", "dashboard.log"),
    problem: join(user, "logs", "not-running.html"),
    /** Where `open` and `stop` reach the running supervisor. Only one can hold it. */
    control:
      platform === "win32" ? `\\\\.\\pipe\\model-switchboard-${id}` : join(root, "control.sock"),
  };
}

type Paths = ReturnType<typeof installPaths>;

export function nodeName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "node.exe" : "node";
}

export function readCurrent(file: string): Current | null {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as Partial<Current>;
    if (typeof data.version !== "string" || !data.version) return null;
    return {
      version: data.version,
      previous: typeof data.previous === "string" ? data.previous : null,
      pending: data.pending === true,
      failed: typeof data.failed === "string" ? data.failed : null,
    };
  } catch {
    return null;
  }
}

export function writeCurrent(file: string, current: Current): void {
  // Written beside the file and renamed, so a crash never leaves half of it behind.
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(current, null, 2)}\n`);
  renameSync(temp, file);
}

export interface RunOptions {
  readyMs?: number;
  stopMs?: number;
  retryMs?: number;
  /** Ends the run, as `stop` does. */
  signal?: AbortSignal;
}

/** Runs the dashboard until told to stop. Returns at once if another supervisor already is. */
export async function run(root: string, options: RunOptions = {}): Promise<void> {
  const { readyMs = READY_MS, stopMs = STOP_MS, retryMs = FIRST_RETRY_MS, signal } = options;
  const paths = installPaths(root);
  mkdirSync(path.dirname(paths.log), { recursive: true });
  let child: ChildProcess | null = null;
  let url: string | null = null;
  let stopping = false;
  let wake = () => {};
  const waiting = new Set<net.Socket>();

  const stop = () => {
    if (stopping) return;
    stopping = true;
    wake();
    const running = child;
    if (!running) return;
    if (running.connected) running.send("stop", () => {});
    else running.kill();
    setTimeout(() => running.kill("SIGKILL"), stopMs).unref();
  };

  const control = await listen(paths, (socket) => {
    // A client that goes away early is no reason to stop.
    socket.on("error", () => {});
    socket.on("close", () => waiting.delete(socket));
    socket.setEncoding("utf8");
    socket.on("data", (data) => {
      const asked = String(data).trim();
      if (asked === "stop") stop();
      else if (asked !== "ready?") socket.destroy();
      else if (url) socket.end(`${url}\n`);
      else waiting.add(socket);
    });
  });
  if (!control) return;
  signal?.addEventListener("abort", stop, { once: true });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  let retry = retryMs;
  try {
    while (!stopping) {
      const current = readCurrent(paths.current);
      if (!current) throw new Error(`${paths.current} is missing or damaged. Install again.`);
      const started = Date.now();
      let late: NodeJS.Timeout | undefined;
      const code = await new Promise<number | null>((resolve) => {
        const running = startVersion(paths, current.version);
        child = running;
        running.on("message", (message) => {
          const ready = (message as { ready?: unknown } | null)?.ready;
          if (typeof ready !== "string") return;
          clearTimeout(late);
          url = ready;
          // It started, so this version is kept.
          if (current.pending) writeCurrent(paths.current, { ...current, pending: false });
          for (const socket of waiting) socket.end(`${url}\n`);
        });
        running.on("error", () => resolve(null));
        running.on("exit", (exitCode) => resolve(exitCode));
        if (current.pending) late = setTimeout(() => running.kill("SIGKILL"), readyMs);
      });
      clearTimeout(late);
      const wasReady = url !== null;
      child = null;
      url = null;
      if (stopping) break;
      if (current.pending && !wasReady && current.previous) {
        writeCurrent(paths.current, {
          version: current.previous,
          previous: null,
          pending: false,
          failed: current.version,
        });
        continue;
      }
      if (code === UPDATE_EXIT && readCurrent(paths.current)?.version !== current.version) continue;
      if (Date.now() - started >= STEADY_MS) retry = retryMs;
      const wait = retry;
      retry = Math.min(retry * 2, MAX_RETRY_MS);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    signal?.removeEventListener("abort", stop);
    await new Promise<void>((resolve) => {
      control.server.close(() => resolve());
      for (const socket of control.sockets) socket.destroy();
    });
  }
}

/** Starts one version, its output going to the log. */
function startVersion(paths: Paths, version: string): ChildProcess {
  const cwd = path.join(paths.versions, version);
  const own = path.join(cwd, nodeName());
  if (existsSync(paths.log) && statSync(paths.log).size > MAX_LOG_BYTES) {
    renameSync(paths.log, `${paths.log}.1`);
  }
  const log = openSync(paths.log, "a");
  try {
    return spawn(
      existsSync(own) ? own : process.execPath,
      [`--env-file-if-exists=${path.join(paths.user, ".env")}`, path.join("src", "main.ts")],
      {
        cwd,
        env: { ...process.env, SWITCHBOARD_INSTALL: paths.root },
        stdio: ["ignore", log, log, "ipc"],
        windowsHide: true,
      },
    );
  } finally {
    closeSync(log);
  }
}

interface Control {
  server: net.Server;
  sockets: Set<net.Socket>;
}

/** Takes the control address, or returns null when a running supervisor has it. */
async function listen(
  paths: Paths,
  onSocket: (socket: net.Socket) => void,
): Promise<Control | null> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    onSocket(socket);
  });
  const tryListen = () =>
    new Promise<boolean>((resolve, reject) => {
      const failed = (error: NodeJS.ErrnoException) =>
        error.code === "EADDRINUSE" ? resolve(false) : reject(error);
      server.once("error", failed);
      server.listen(paths.control, () => {
        server.off("error", failed);
        resolve(true);
      });
    });
  if (await tryListen()) return { server, sockets };
  if (await connect(paths)) return null;
  // A socket file nothing answers on was left by a supervisor that was killed.
  if (process.platform !== "win32") rmSync(paths.control, { force: true });
  return (await tryListen()) ? { server, sockets } : null;
}

async function connect(paths: Paths): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(paths.control);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * Sends the running supervisor a word and returns its answer, "" when it only hung up. Null means
 * none is running, or it didn't answer in time.
 */
async function ask(paths: Paths, word: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let answer = "";
    const socket = net.connect(paths.control, () => socket.write(`${word}\n`));
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("data", (data) => (answer += String(data)));
    socket.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(answer.trim());
    });
  });
}

/** Stops the dashboard and its supervisor. True once neither is running. */
export async function stop(root: string, timeoutMs = STOP_MS + 10_000): Promise<boolean> {
  const paths = installPaths(root);
  if (!(await connect(paths))) return true;
  // The supervisor hangs up only once the dashboard has ended.
  await ask(paths, "stop", timeoutMs);
  return !(await connect(paths));
}

/** Waits for the dashboard to answer, and returns its address, or null if it doesn't in time. */
export async function whenReady(root: string, timeoutMs = READY_MS): Promise<string | null> {
  const paths = installPaths(root);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const answer = await ask(paths, "ready?", until - Date.now());
    if (answer) return answer;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

export function launchAgentFile(home: string = os.homedir()): string {
  return path.join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT}.plist`);
}

/** Starts the supervisor in the background, where it outlives this process. */
export function startInBackground(root: string): void {
  const agent = launchAgentFile();
  if (process.platform === "darwin" && existsSync(agent)) {
    // Only launchd can put it in your login session, where it can show a folder picker. The file
    // may be another copy's, such as one installed in a test.
    if (readFileSync(agent, "utf8").includes(installPaths(root).supervisor)) {
      const domain = `gui/${process.getuid?.()}`;
      spawnSync("launchctl", ["bootstrap", domain, agent], { stdio: "ignore" });
      const started = spawnSync("launchctl", ["kickstart", `${domain}/${LAUNCH_AGENT}`], {
        stdio: "ignore",
      });
      if (started.status === 0) return;
    }
  }
  const paths = installPaths(root);
  // Detached, it has no console on Windows, so the dashboard gets a hidden one of its own, which
  // the CLIs and MCP servers it starts share. At login Windows starts it another way: see
  // installer/windows.iss.
  const child = spawn(paths.node, [paths.supervisor, "run"], {
    cwd: root,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
}

/** Opens an address or a file in the default browser. */
function show(target: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [target]]
      : process.platform === "win32"
        ? // The empty argument is start's window title, so the target is never taken for one.
          ["cmd", ["/c", "start", "", target]]
        : ["xdg-open", [target]];
  const child = spawn(command as string, args as string[], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => console.log(`Open ${target} in your browser.`));
  child.unref();
}

/** Starts the dashboard if needed and opens it. False when it didn't start. */
export async function open(root: string, timeoutMs?: number): Promise<boolean> {
  const paths = installPaths(root);
  if (!(await connect(paths))) startInBackground(root);
  const url = await whenReady(root, timeoutMs);
  if (url) {
    show(url);
    return true;
  }
  const text = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  mkdirSync(path.dirname(paths.problem), { recursive: true });
  writeFileSync(
    paths.problem,
    `<!doctype html><meta charset="utf-8"><title>Model Switchboard didn't start</title>
<h1>Model Switchboard didn't start</h1>
<p>Restart your computer and open it again. If it still doesn't start, this file says why:</p>
<p><code>${text(paths.log)}</code></p>
`,
  );
  show(paths.problem);
  return false;
}

if (import.meta.main) {
  const root = import.meta.dirname;
  const command = process.argv[2];
  if (command === "run") {
    await run(root);
  } else if (command === "open") {
    process.exitCode = (await open(root)) ? 0 : 1;
  } else if (command === "stop") {
    process.exitCode = (await stop(root)) ? 0 : 1;
  } else {
    console.error("Usage: supervisor.mts run | open | stop");
    process.exitCode = 2;
  }
}
