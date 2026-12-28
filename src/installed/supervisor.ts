import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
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
 * and moves it to a downloaded update, going back if the new version doesn't work.
 *
 * The installer copies this one file beside the versions, as supervisor.mts, where no update
 * replaces it. So it imports nothing but Node, and stays small.
 *
 *   node supervisor.mts run    Run the dashboard until told to stop. Started at login.
 *   node supervisor.mts open   Start it if it isn't running, then open it in the browser.
 *   node supervisor.mts stop   Stop it and wait until it has.
 */

export const LAUNCH_AGENT = "io.github.grffn9.model-switchboard";

const READY_MS = 2 * 60_000;
/** An update is on trial until it has run this long, well past its own first look for a newer one. */
const TRIAL_MS = 5 * 60_000;
/** An update on trial is undone after this many failed tries, over at least this long. */
const TRIES = 3;
const UNDO_MS = 30_000;
/** How often the time an update has been running is counted. */
const TICK_MS = 5_000;
const STOP_MS = 30_000;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
const MAX_TRIAL_RETRY_MS = 8_000;
/** A run this long means the crash before it is over, so the next one is retried quickly. */
const STEADY_MS = 5 * 60_000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Which version runs. Kept in current.json. */
export interface Current {
  version: string;
  /** The version before this one, to go back to. */
  previous: string | null;
  /** Just updated, and on trial: not yet seen to start and keep running. */
  pending: boolean;
  /** An update that didn't work here. It is never installed again. */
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
  trialMs?: number;
  undoMs?: number;
  tickMs?: number;
  stopMs?: number;
  retryMs?: number;
  /** Ends the run, as `stop` does. */
  signal?: AbortSignal;
}

/** Runs the dashboard until told to stop. Returns at once if another supervisor already is. */
export async function run(root: string, options: RunOptions = {}): Promise<void> {
  const {
    readyMs = READY_MS,
    trialMs = TRIAL_MS,
    undoMs = UNDO_MS,
    tickMs = TICK_MS,
    stopMs = STOP_MS,
    retryMs = FIRST_RETRY_MS,
    signal,
  } = options;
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

  /** Saves which version runs. On Windows this fails while another program has the file open. */
  const save = (next: Current): boolean => {
    try {
      writeCurrent(paths.current, next);
      return true;
    } catch (error) {
      note(paths, `Couldn't save ${paths.current}: ${String(error)}`);
      return false;
    }
  };

  let retry = retryMs;
  /** Waits before the next start, longer each time. */
  const pause = async (max: number) => {
    const wait = Math.min(retry, max);
    retry = Math.min(retry * 2, MAX_RETRY_MS);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, wait);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  };

  /** The failed tries of the update on trial, and when the first was. */
  let tries = { version: "", failed: 0, since: 0 };
  /** Whether an update was just undone and the version before it hasn't been started yet. */
  let wentBack = false;
  /** Whether the mark of an undone update has to come off, since it wasn't to blame. */
  let unmark = false;
  const takeMarkOff = (now: Current) => {
    if (unmark && save({ ...now, failed: null })) unmark = false;
  };
  try {
    while (!stopping) {
      const current = readCurrent(paths.current);
      if (!current) {
        if (!existsSync(paths.current)) {
          throw new Error(`${paths.current} is missing. Install again.`);
        }
        // Another program can have it open on Windows, which is over soon.
        note(paths, `Couldn't read ${paths.current}. Trying again.`);
        await pause(MAX_RETRY_MS);
        continue;
      }
      takeMarkOff(current);
      const started = Date.now();
      let clock: NodeJS.Timeout | undefined;
      let hung = false;
      await new Promise<void>((resolve) => {
        let running: ChildProcess;
        try {
          running = startVersion(paths, current.version);
        } catch (error) {
          // Node throws what it doesn't report as an error event, such as a program this computer
          // can't run. That must not end the supervisor, or a bad update could never be undone.
          note(paths, `Couldn't start version ${current.version}: ${String(error)}`);
          return resolve();
        }
        child = running;
        // Counted in ticks, since a timer also runs while the computer sleeps. After that, only
        // one tick is due.
        let awake = 0;
        running.on("message", (message) => {
          const ready = (message as { ready?: unknown } | null)?.ready;
          if (typeof ready !== "string") return;
          url = ready;
          awake = 0;
          for (const socket of waiting) socket.end(`${url}\n`);
        });
        running.on("error", (error) => {
          note(paths, `Couldn't start version ${current.version}: ${error.message}`);
          resolve();
        });
        running.on("exit", () => resolve());
        if (!current.pending) return;
        clock = setInterval(() => {
          awake += tickMs;
          if (awake < (url === null ? readyMs : trialMs)) return;
          if (url === null) {
            hung = true;
            running.kill("SIGKILL");
            return;
          }
          // It works. If the file can't be read or saved now, the next tick tries again. A newer
          // update put in place meanwhile has a trial of its own.
          const now = readCurrent(paths.current);
          if (!now || (now.version === current.version && !save({ ...now, pending: false })))
            return;
          current.pending = false;
          clearInterval(clock);
        }, tickMs);
      });
      clearInterval(clock);
      const wasReady = url !== null;
      child = null;
      url = null;
      if (stopping) break;
      const now = readCurrent(paths.current) ?? current;
      // It put an update in place before it ended.
      if (now.version !== current.version) continue;
      // The version before the update doesn't start either, so something else is wrong, such as a
      // mistake in your config. The update can be tried again.
      if (wentBack && !wasReady) unmark = true;
      wentBack = false;
      takeMarkOff(now);
      if (now.pending && now.previous) {
        // One failure can have nothing to do with the update, such as when the computer shuts down
        // or a virus scanner has its files open.
        if (tries.version !== now.version) {
          tries = { version: now.version, failed: 0, since: performance.now() };
          retry = retryMs;
        }
        tries.failed += hung ? 2 : 1;
        if (tries.failed >= TRIES && performance.now() - tries.since >= undoMs) {
          note(paths, `Version ${now.version} doesn't work here. Going back to ${now.previous}.`);
          const back = { version: now.previous, previous: null, pending: false };
          // If it can't be saved, this version gets another try and is undone after that.
          if (save({ ...back, failed: now.version })) {
            wentBack = true;
            unmark = false;
            tries.version = "";
            retry = retryMs;
            continue;
          }
        }
      }
      if (Date.now() - started >= STEADY_MS) retry = retryMs;
      await pause(now.pending ? MAX_TRIAL_RETRY_MS : MAX_RETRY_MS);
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

/** Adds a line of the supervisor's own to the dashboard's log. */
function note(paths: Paths, line: string): void {
  try {
    appendFileSync(paths.log, `${line}\n`);
  } catch {
    // Nothing here depends on it.
  }
}

/**
 * Opens the log, starting a new one when it's large. Another program can have it locked on Windows,
 * which is no reason not to run: the dashboard then goes on with the large log, or with none.
 */
function openLog(file: string): number | "ignore" {
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
  } catch {
    // It isn't there yet, or it's locked.
  }
  try {
    return openSync(file, "a");
  } catch {
    return "ignore";
  }
}

/** Starts one version, its output going to the log. */
function startVersion(paths: Paths, version: string): ChildProcess {
  const cwd = path.join(paths.versions, version);
  const own = path.join(cwd, nodeName());
  const log = openLog(paths.log);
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
    if (log !== "ignore") closeSync(log);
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
  const left = inode(paths.control);
  if (await connect(paths)) return null;
  // One that is just starting may not answer at once.
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (await connect(paths)) return null;
  // On macOS and Linux a supervisor that was killed leaves its socket file behind. Another one
  // starting now may have cleared it already and put its own there, which must stay. So the file is
  // moved aside, and put back if it isn't the one that didn't answer.
  const aside = `${paths.control}.${process.pid}`;
  try {
    if (left !== null && inode(paths.control) === left) {
      renameSync(paths.control, aside);
      if (inode(aside) !== left) {
        renameSync(aside, paths.control);
        return null;
      }
    }
  } catch {
    // The other one was quicker. Only one of them gets to listen.
  }
  const listening = await tryListen();
  // Not before, or a new file could get the old one's number.
  rmSync(aside, { force: true });
  return listening ? { server, sockets } : null;
}

/** The number that tells a file from another one with the same name, or null if there is none. */
function inode(file: string): number | null {
  return process.platform === "win32"
    ? null
    : (statSync(file, { throwIfNoEntry: false })?.ino ?? null);
}

/** Whether a supervisor is running and answers. */
export async function connect(paths: Paths): Promise<boolean> {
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

/** Names of keys, tokens, passwords and the like, and which Anthropic account is used. */
const SECRET = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(?:_|$)|^ANTHROPIC_/i;
/** On Wayland this lets the browser come to the front. It's no sign-in token. */
const ACTIVATION = "XDG_ACTIVATION_TOKEN";

/**
 * The environment without keys set in your shell, which a browser would otherwise keep. The rest of
 * the app has launcherEnv in src/open-browser.ts for this, which can't be imported here. This one
 * goes by broader names, since updates don't replace this file when there's a new kind of key.
 */
export function browserEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name === ACTIVATION || !SECRET.test(name)),
  );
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
    env: browserEnv(process.env),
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
  mkdirSync(path.dirname(paths.problem), { recursive: true });
  writeFileSync(paths.problem, problemPage(paths));
  show(paths.problem);
  return false;
}

/** What someone sees when the dashboard doesn't start. */
export function problemPage(paths: Paths): string {
  const text = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  // A restart starts the count of an update's failed tries again, so it would only take longer.
  const advice = readCurrent(paths.current)?.pending
    ? "It was just updated. Leave your computer on and open it again in 5 minutes. If the new version doesn't work here, the one before it is back by then."
    : "Restart your computer and open it again.";
  return `<!doctype html><meta charset="utf-8"><title>Model Switchboard didn't start</title>
<h1>Model Switchboard didn't start</h1>
<p>${advice} If it still doesn't start, this file says why:</p>
<p><code>${text(paths.log)}</code></p>
`;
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
