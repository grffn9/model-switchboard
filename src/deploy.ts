import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readActivity, workInProgress } from "./activity.ts";
import type { Activity } from "./activity.ts";
import { Alerts, takeAlertChannel } from "./alerts.ts";
import { ExecError, execText, shellCheck } from "./commands.ts";
import type { Exec, RunCheck } from "./commands.ts";
import type { AutopilotView } from "./autopilot.ts";
import { REPO_ROOT } from "./config.ts";
import { restoreFirstVariable } from "./env-file.ts";
import type { SessionSummary } from "./sessions.ts";

/**
 * Updates a dashboard left running on a server to the latest commit of its branch's upstream,
 * without cutting anything short: it pauses autopilot so no new build starts, waits for the work
 * in progress to finish, fast-forwards the checkout, and restarts the dashboard.
 * A version that doesn't come back up is rolled back and skipped until a newer commit lands.
 */

const MAX_WAIT_MS = 12 * 60 * 60_000;
const POLL_MS = 30_000;
const STARTUP_MS = 2 * 60_000;
const STARTUP_POLL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** An update that changes one of these needs `npm ci`. */
const DEPENDENCY_FILES = ["package.json", "package-lock.json", ".npmrc"];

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
  /**
   * An update under way: the commit the dashboard last ran on, and the one it is moving to. Set
   * before the checkout changes and cleared once the dashboard runs on a commit with the
   * dependencies to match, so the next run finishes an update that was cut short.
   */
  pending: { from: string; to: string } | null;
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
  /**
   * Stops the deploy, as when systemd does: waits and npm ci end early, and nothing further is
   * started. The next run finishes an update that was under way.
   */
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
    const { failed, pending } = data;
    return {
      failed:
        failed && typeof failed.commit === "string"
          ? { commit: failed.commit, reason: String(failed.reason ?? ""), at: Number(failed.at) }
          : null,
      resume: data.resume === true,
      pending:
        pending && typeof pending.from === "string" && typeof pending.to === "string"
          ? { from: pending.from, to: pending.to }
          : null,
    };
  } catch {
    return { failed: null, resume: false, pending: null };
  }
}

/** True when nothing listens on the port, so the dashboard isn't running. */
function refused(error: unknown): boolean {
  return (error as { cause?: { code?: unknown } } | null)?.cause?.code === "ECONNREFUSED";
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
  const head = await git("rev-parse", "HEAD");
  const target = await git("rev-parse", "@{upstream}");
  const pending = state.pending;
  // The last commit the dashboard is known to run on, with the dependencies to match.
  const base = pending?.from ?? head;
  if (!pending && head === target) {
    return { outcome: "up-to-date", message: `Up to date at ${short(head)}.` };
  }
  try {
    await git("merge-base", "--is-ancestor", head, target);
  } catch {
    return failed(
      `${short(head)} has commits its upstream doesn't, and a deploy only fast-forwards.`,
    );
  }
  // A commit that was rolled back is never deployed again, so an update it cut short goes back.
  const goal = state.failed?.commit === target ? base : target;
  if (!pending && goal === head) {
    return {
      outcome: "skipped",
      message: `${short(target)} was rolled back (${state.failed?.reason}). Waiting for a newer commit.`,
    };
  }
  if (pending) {
    log(
      `An update from ${short(pending.from)} to ${short(pending.to)} was cut short. Finishing it.`,
    );
  }

  /** What the dashboard is doing: null when it isn't running, undefined when that's unknown. */
  const look = async (): Promise<Activity | null | undefined> => {
    try {
      return await api.activity();
    } catch (error) {
      log(`Couldn't tell what the dashboard is doing: ${reasonOf(error)}`);
      return undefined;
    }
  };
  const started = now();
  let said = "";
  /** Waits until nothing runs or the dashboard is down. Returns why it stopped waiting early. */
  const waitForIdle = async (): Promise<string | null> => {
    let activity = await look();
    while (activity === undefined || (activity && workInProgress(activity).length)) {
      if (signal?.aborted) break;
      if (now() - started >= maxWaitMs) {
        return `Still busy after ${minutes(maxWaitMs)}. The next run tries again.`;
      }
      if (activity) {
        const busy = new Intl.ListFormat("en-GB").format(workInProgress(activity));
        const line = `Waiting for ${busy} to finish.`;
        if (line !== said) log(line);
        said = line;
      }
      await sleep(pollMs, signal);
      activity = await look();
    }
    return signal?.aborted ? "Stopped while waiting for the dashboard to be idle." : null;
  };

  /** True once the restarted dashboard answers, false if it doesn't within startupMs or a stop. */
  const comesUp = async (): Promise<boolean> => {
    const until = now() + startupMs;
    do {
      await sleep(STARTUP_POLL_MS, signal);
      if (await api.activity().catch(() => null)) return true;
    } while (now() < until && !signal?.aborted);
    return false;
  };

  const update = async (): Promise<DeployResult> => {
    const waited = await waitForIdle();
    if (waited) return failed(waited);
    state.pending = { from: base, to: goal };
    save();
    /** A step cut short by a stop says nothing about the version, and pending stays set. */
    const stopped = (): DeployResult =>
      failed(`Stopped partway through the update to ${short(goal)}. The next run finishes it.`);
    if (head !== goal) {
      try {
        // Going back only finishes a rollback that was cut short; it keeps local edits too.
        if (goal === base) await git("reset", "--keep", "--quiet", goal);
        else await git("merge", "--ff-only", "--quiet", goal);
      } catch (error) {
        if (signal?.aborted) return stopped();
        // Nothing changed: git refuses before touching a file, such as one you edited locally.
        if (!pending) {
          state.pending = null;
          save();
        }
        return failed(`Couldn't move to ${short(goal)}: ${reasonOf(error)}`);
      }
    }
    // After an update was cut short, the installed dependencies may match neither commit.
    const reinstall =
      pending !== null ||
      (await git("diff", "--name-only", base, goal, "--", ...DEPENDENCY_FILES)) !== "";
    const install = async () => {
      log("Running npm ci.");
      return runCheck("npm ci", cwd, signal ?? new AbortController().signal);
    };
    const restartOn = async (commit: string): Promise<string | null> => {
      log(`Restarting on ${short(commit)}.`);
      try {
        await exec(restart[0] ?? "", restart.slice(1), { cwd });
      } catch (error) {
        return `The restart failed: ${reasonOf(error)}`;
      }
      return (await comesUp())
        ? null
        : `The dashboard didn't answer within ${minutes(startupMs)} of restarting`;
    };
    const done = (): void => {
      state.pending = null;
      save();
    };

    /** Goes back to base. Pending stays set when that fails too, for the next run to retry. */
    const rollBack = async (reason: string, restarted: boolean): Promise<DeployResult> => {
      if (signal?.aborted) return stopped();
      if (goal === base) return failed(`${reason}. The next run tries again.`);
      log(`${reason}. Going back to ${short(base)}.`);
      const stoppedGoingBack = () =>
        failed(`Stopped partway through going back to ${short(base)}. The next run finishes it.`);
      state.failed = { commit: goal, reason, at: now() };
      save();
      // --keep, unlike --hard, keeps local edits. The fast-forward didn't touch any of them.
      await git("reset", "--keep", "--quiet", base);
      if (signal?.aborted) return stoppedGoingBack();
      if (reinstall) {
        const installed = await install();
        if (signal?.aborted) return stoppedGoingBack();
        if (!installed.ok) {
          return failed(
            `${reason}, and npm ci for ${short(base)} failed too: ${brief(installed.output)}`,
          );
        }
      }
      if (restarted) {
        const again = await restartOn(base);
        if (again && signal?.aborted) return stoppedGoingBack();
        if (again) return failed(`${reason}, and on ${short(base)}: ${again}`);
      }
      done();
      return {
        outcome: "rolled-back",
        message: `${reason}. Back on ${short(base)}; ${short(goal)} is skipped until a newer commit lands.`,
      };
    };

    if (reinstall) {
      const installed = await install();
      if (!installed.ok) return rollBack(`npm ci failed: ${brief(installed.output)}`, false);
    }
    // A session started while npm ci ran would be cut short by the restart.
    const idle = await waitForIdle();
    if (idle) return failed(`${idle} The update to ${short(goal)} is finished by the next run.`);
    const why = await restartOn(goal);
    if (why) return rollBack(why, true);
    done();
    if (goal === base) {
      return {
        outcome: "deployed",
        message: `Back on ${short(base)}, which a rollback was cut short on the way to; ${short(target)} stays skipped.`,
      };
    }
    state.failed = null;
    save();
    return { outcome: "deployed", message: `Deployed ${short(goal)} (was ${short(base)}).` };
  };

  const first = await look();
  if (first === undefined) {
    return failed("Couldn't tell whether the dashboard is busy, so nothing changed.");
  }
  // A pause an earlier run couldn't lift is this run's to lift.
  let pausedHere = state.resume;
  if (first && !first.paused) {
    // Saved first, so a run that is killed partway still gets autopilot going again.
    state.resume = true;
    save();
    await api.setPaused(true);
    pausedHere = true;
    log("Paused autopilot, so no new build starts.");
  }
  try {
    // The wait looks again, so a build that started just before the pause is waited for too.
    return await update();
  } finally {
    if (pausedHere) await resume();
  }
}

/** The dashboard's own API on this machine. */
export function dashboardApi(
  port: number,
  fetchFn: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): DashboardApi {
  const base = `http://127.0.0.1:${port}`;
  // Each request gets a new connection. One kept from an earlier request can be reset once the
  // dashboard stops, as on Windows, which says nothing sure; a new one is refused.
  const close = { connection: "close" };
  /** The answer, null when the dashboard isn't running, or undefined when it has no such route. */
  const ask = async <T>(url: string): Promise<T | null | undefined> => {
    let res: Response;
    try {
      res = await fetchFn(`${base}${url}`, {
        headers: close,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Only a refused connection shows it isn't running. A timeout says nothing about its work.
      if (refused(error)) return null;
      throw new Error(`GET ${url} failed: ${reasonOf(error)}`, { cause: error });
    }
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`);
    return (await res.json()) as T;
  };
  const get = async <T>(url: string): Promise<T | null> => {
    const answer = await ask<T>(url);
    if (answer === undefined) throw new Error(`GET ${url} answered 404`);
    return answer;
  };
  return {
    async activity() {
      const reported = await ask<Activity>("/api/activity");
      if (reported !== undefined) return reported;
      // This script comes from the checkout, so it can be newer than the dashboard it updates. One
      // without the route still lists its builds and sessions, but can't say what else it is doing.
      const autopilot = await get<AutopilotView>("/api/autopilot");
      const listed = autopilot && (await get<{ sessions: SessionSummary[] }>("/api/sessions"));
      if (!autopilot || !listed) return null;
      const { paused, builds, sessions } = readActivity({
        autopilot: { view: () => autopilot },
        sessions: { list: () => listed.sessions },
      });
      return { paused, builds, sessions };
    },
    async setPaused(paused) {
      const res = await fetchFn(`${base}/api/autopilot/pause`, {
        method: "POST",
        headers: { ...close, "content-type": "application/json" },
        body: JSON.stringify({ paused }),
        signal: AbortSignal.timeout(timeoutMs),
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
    await alerts.resolveAll(DEPLOY_PREFIX);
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
  restoreFirstVariable(env);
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
