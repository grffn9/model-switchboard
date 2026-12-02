import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Alerts, takeAlertChannel } from "./alerts.ts";
import { ExecError, execText, shellCheck } from "./commands.ts";
import type { Exec, RunCheck } from "./commands.ts";
import type { AutopilotView } from "./autopilot.ts";
import { REPO_ROOT } from "./config.ts";
import type { SessionSummary } from "./sessions.ts";

/**
 * Updates a dashboard left running on a server to the latest commit of its branch's upstream,
 * without cutting anything short: it pauses autopilot so no new build starts, waits for builds
 * and sessions in progress to finish, fast-forwards the checkout, and restarts the dashboard.
 * A version that doesn't come back up is rolled back and skipped until a newer commit lands.
 */

const MAX_WAIT_MS = 12 * 60 * 60_000;
const POLL_MS = 30_000;
const STARTUP_MS = 2 * 60_000;
const STARTUP_POLL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** An update that changes one of these needs `npm ci`. */
const DEPENDENCY_FILES = ["package.json", "package-lock.json", ".npmrc"];

/** What the running dashboard is doing. */
export interface Activity {
  /** Whether autopilot is on in the config. When it's off there is nothing to pause. */
  autopilot: boolean;
  paused: boolean;
  /** Autopilot builds in progress. */
  builds: number;
  /** Other sessions with a run in progress. */
  sessions: number;
}

export interface DashboardApi {
  /** What the dashboard is doing, or null when it isn't answering. */
  activity(): Promise<Activity | null>;
  setPaused(paused: boolean): Promise<void>;
}

/** Kept between runs in `data/deploy.json`. */
export interface DeployState {
  /** A commit that was deployed and didn't come up, skipped until the upstream moves past it. */
  failed: { commit: string; reason: string; at: number } | null;
  /** Autopilot was paused by a deploy that ended before it could resume it. */
  resume: boolean;
}

export interface DeployDeps {
  /** The checkout the dashboard runs from. */
  cwd: string;
  exec: Exec;
  /** Runs `npm ci` through the shell, so it works as typed on every OS. */
  runCheck: RunCheck;
  api: DashboardApi;
  /** The program and arguments that restart the dashboard, such as `systemctl --user restart`. */
  restart: string[];
  stateFile: string;
  log?: (line: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  /** Ends the wait for builds and sessions early, as when the deploy itself is stopped. */
  signal?: AbortSignal;
  maxWaitMs?: number;
  pollMs?: number;
  startupMs?: number;
}

export type DeployOutcome = "up-to-date" | "skipped" | "deployed" | "rolled-back" | "failed";

export interface DeployResult {
  outcome: DeployOutcome;
  message: string;
}

/** Resolves after `ms`, or as soon as the signal aborts. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function short(commit: string): string {
  return commit.slice(0, 7);
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function minutes(ms: number): string {
  return ms >= 120 * 60_000
    ? plural(Math.round(ms / 3_600_000), "hour")
    : plural(ms / 60_000, "minute");
}

/** A command's output on one line, its end kept, where the reason usually is. */
function brief(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .slice(-500);
}

function reasonOf(error: unknown): string {
  if (error instanceof ExecError) return brief(error.output) || error.message;
  return error instanceof Error ? error.message : String(error);
}

export function readState(file: string): DeployState {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as Partial<DeployState>;
    const failed = data.failed;
    return {
      failed:
        failed && typeof failed.commit === "string"
          ? { commit: failed.commit, reason: String(failed.reason ?? ""), at: Number(failed.at) }
          : null,
      resume: data.resume === true,
    };
  } catch {
    return { failed: null, resume: false };
  }
}

function writeState(file: string, state: DeployState): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

export async function deploy(deps: DeployDeps): Promise<DeployResult> {
  const {
    cwd,
    exec,
    runCheck,
    api,
    restart,
    stateFile,
    signal,
    log = console.log,
    sleep = delay,
    now = Date.now,
    maxWaitMs = MAX_WAIT_MS,
    pollMs = POLL_MS,
    startupMs = STARTUP_MS,
  } = deps;
  const git = async (...args: string[]) => (await exec("git", args, { cwd })).trim();
  const state = readState(stateFile);
  const save = () => writeState(stateFile, state);
  const failed = (message: string): DeployResult => ({ outcome: "failed", message });

  /** Resumes autopilot, or leaves that to the next run when the dashboard isn't answering. */
  const resume = async (): Promise<void> => {
    try {
      if (await api.activity()) {
        await api.setPaused(false);
        state.resume = false;
        save();
        log("Resumed autopilot.");
        return;
      }
    } catch (error) {
      log(`Couldn't resume autopilot: ${reasonOf(error)}`);
    }
    log("Autopilot stays paused until the next deploy run finds the dashboard answering.");
  };

  if (state.resume) await resume();

  try {
    await git("rev-parse", "--abbrev-ref", "@{upstream}");
  } catch {
    return failed(
      "This branch has no upstream to deploy from. Set one with git branch --set-upstream-to.",
    );
  }
  await git("fetch", "--quiet");
  const current = await git("rev-parse", "HEAD");
  const target = await git("rev-parse", "@{upstream}");
  if (current === target)
    return { outcome: "up-to-date", message: `Up to date at ${short(current)}.` };
  try {
    await git("merge-base", "--is-ancestor", current, target);
  } catch {
    return failed(
      `${short(current)} has commits its upstream doesn't, and a deploy only fast-forwards.`,
    );
  }
  if (state.failed?.commit === target) {
    return {
      outcome: "skipped",
      message: `${short(target)} was rolled back (${state.failed.reason}). Waiting for a newer commit.`,
    };
  }

  /** True once the restarted dashboard answers, false if it doesn't within startupMs. */
  const comesUp = async (): Promise<boolean> => {
    const until = now() + startupMs;
    do {
      await sleep(STARTUP_POLL_MS);
      if (await api.activity().catch(() => null)) return true;
    } while (now() < until);
    return false;
  };

  const update = async (): Promise<DeployResult> => {
    try {
      await git("merge", "--ff-only", "--quiet", target);
    } catch (error) {
      // Nothing changed: git refuses before touching a file, such as one you edited locally.
      return failed(`Couldn't fast-forward to ${short(target)}: ${reasonOf(error)}`);
    }
    const dependencies =
      (await git("diff", "--name-only", current, target, "--", ...DEPENDENCY_FILES)) !== "";
    const install = async () => {
      log("Dependencies changed. Running npm ci.");
      return runCheck("npm ci", cwd, new AbortController().signal);
    };

    const rollBack = async (reason: string, restarted: boolean): Promise<DeployResult> => {
      log(`${reason}. Going back to ${short(current)}.`);
      state.failed = { commit: target, reason, at: now() };
      save();
      // --keep, unlike --hard, keeps local edits. The fast-forward didn't touch any of them.
      await git("reset", "--keep", "--quiet", current);
      if (dependencies) {
        const reinstall = await install();
        if (!reinstall.ok) {
          return failed(
            `${reason}, and npm ci for ${short(current)} failed too: ${brief(reinstall.output)}`,
          );
        }
      }
      if (restarted) {
        try {
          await exec(restart[0] ?? "", restart.slice(1), { cwd });
        } catch (error) {
          return failed(
            `${reason}, and restarting ${short(current)} failed too: ${reasonOf(error)}`,
          );
        }
        if (!(await comesUp())) {
          return failed(
            `${reason}, and ${short(current)} didn't come back either. See the server's logs.`,
          );
        }
      }
      return {
        outcome: "rolled-back",
        message: `${reason}. Back on ${short(current)}; ${short(target)} is skipped until a newer commit lands.`,
      };
    };

    if (dependencies) {
      const installed = await install();
      if (!installed.ok) return rollBack(`npm ci failed: ${brief(installed.output)}`, false);
    }
    log(`Restarting on ${short(target)}.`);
    try {
      await exec(restart[0] ?? "", restart.slice(1), { cwd });
    } catch (error) {
      return rollBack(`The restart failed: ${reasonOf(error)}`, true);
    }
    if (!(await comesUp())) {
      return rollBack(
        `The dashboard didn't answer within ${minutes(startupMs)} of restarting`,
        true,
      );
    }
    state.failed = null;
    save();
    return { outcome: "deployed", message: `Deployed ${short(target)} (was ${short(current)}).` };
  };

  let activity = await api.activity();
  // A pause an earlier run couldn't lift is this run's to lift.
  let pausedHere = state.resume;
  if (activity?.autopilot && !activity.paused) {
    // Saved first, so a run that is killed partway still gets autopilot going again.
    state.resume = true;
    save();
    await api.setPaused(true);
    pausedHere = true;
    log("Paused autopilot, so no new build starts.");
  }
  try {
    const started = now();
    let said = "";
    while (activity && (activity.builds > 0 || activity.sessions > 0)) {
      if (signal?.aborted) return failed("Stopped while waiting for the dashboard to be idle.");
      if (now() - started >= maxWaitMs) {
        return failed(`Still busy after ${minutes(maxWaitMs)}. The next run tries again.`);
      }
      const busy = [
        activity.builds ? plural(activity.builds, "autopilot build") : "",
        activity.sessions ? plural(activity.sessions, "session") : "",
      ].filter(Boolean);
      const line = `Waiting for ${busy.join(" and ")} to finish.`;
      if (line !== said) log(line);
      said = line;
      await sleep(pollMs, signal);
      activity = await api.activity();
    }
    return await update();
  } finally {
    if (pausedHere) await resume();
  }
}

/** The dashboard's own API on this machine. */
export function dashboardApi(port: number, fetchFn: typeof fetch = fetch): DashboardApi {
  const base = `http://127.0.0.1:${port}`;
  const get = async <T>(url: string): Promise<T | null> => {
    let res: Response;
    try {
      res = await fetchFn(`${base}${url}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch {
      return null; // Not listening, or not answering.
    }
    if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`);
    return (await res.json()) as T;
  };
  return {
    async activity() {
      const autopilot = await get<AutopilotView>("/api/autopilot");
      const listed = autopilot && (await get<{ sessions: SessionSummary[] }>("/api/sessions"));
      if (!autopilot || !listed) return null;
      // A build's agent runs in a session of its own, which counts as the build.
      const builds = new Set(autopilot.builds.map((build) => build.sessionId));
      return {
        autopilot: autopilot.enabled,
        paused: autopilot.paused,
        builds: autopilot.running,
        sessions: listed.sessions.filter(
          (session) => session.status === "running" && !builds.has(session.id),
        ).length,
      };
    },
    async setPaused(paused) {
      const res = await fetchFn(`${base}/api/autopilot/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paused }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Couldn't ${paused ? "pause" : "resume"} autopilot: HTTP ${res.status}`);
      }
    },
  };
}

/** Deploy alerts' keys, all cleared by a deploy that works. */
const DEPLOY_PREFIX = "deploy:";

/**
 * Tells you about a deploy that failed or was rolled back, once per distinct failure: a check
 * that fails the same way every 15 minutes alerts once. A deploy that works, or finds nothing
 * to do, clears them. A skipped commit or a deploy that was stopped says nothing.
 */
export async function alertDeploy(
  alerts: Pick<Alerts, "raise" | "resolveAll">,
  result: DeployResult,
  stopped = false,
): Promise<void> {
  if (result.outcome === "deployed" || result.outcome === "up-to-date") {
    alerts.resolveAll(DEPLOY_PREFIX);
    return;
  }
  if (result.outcome !== "failed" && result.outcome !== "rolled-back") return;
  // Stopped by you or by systemd, such as at shutdown: nothing went wrong.
  if (stopped && result.outcome === "failed") return;
  const hash = createHash("sha256").update(result.message).digest("hex").slice(0, 16);
  await alerts.raise(`${DEPLOY_PREFIX}${hash}`, {
    title: result.outcome === "rolled-back" ? "A deploy was rolled back" : "A deploy failed",
    message: `${result.message} The deploy's log has the details (journalctl --user -u model-switchboard-deploy under systemd).`,
  });
}

const USAGE = `Usage: node src/deploy.ts -- <command that restarts the dashboard>
Example: node src/deploy.ts -- systemctl --user restart model-switchboard.service`;

/** Runs a deploy from the command line, returning the exit code. */
export async function main(argv: string[], env = process.env): Promise<number> {
  const restart = argv[0] === "--" ? argv.slice(1) : argv;
  if (!restart.length) {
    console.error(USAGE);
    return 2;
  }
  const port = Number(env.SWITCHBOARD_PORT || 4319);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("SWITCHBOARD_PORT must be a port number");
    return 2;
  }
  // Taken out of the environment before npm ci or a restart runs.
  const alerts = new Alerts({
    channel: takeAlertChannel(env),
    file: path.join(REPO_ROOT, "data", "alerts.json"),
    env,
  });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    let result: DeployResult;
    try {
      result = await deploy({
        cwd: REPO_ROOT,
        exec: execText,
        runCheck: shellCheck(env),
        api: dashboardApi(port),
        restart,
        stateFile: path.join(REPO_ROOT, "data", "deploy.json"),
        signal: controller.signal,
      });
    } catch (error) {
      result = { outcome: "failed", message: `The deploy stopped on an error: ${reasonOf(error)}` };
    }
    console.log(result.message);
    await alertDeploy(alerts, result, controller.signal.aborted);
    return result.outcome === "failed" || result.outcome === "rolled-back" ? 1 : 0;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(reasonOf(error));
      process.exitCode = 1;
    },
  );
}
