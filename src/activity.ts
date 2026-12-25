import type { AutopilotView } from "./autopilot.ts";
import type { AppsView } from "./orchestrator.ts";
import type { SessionSummary } from "./sessions.ts";

/**
 * What the dashboard is doing that a restart would cut short. Both ways of updating wait for it:
 * the installed updater asks in the same process, and a deploy through `GET /api/activity`.
 */

/** Counts only, so nothing you or a model wrote leaves with them. */
export interface Activity {
  /** Whether autopilot is paused. That holds back apps' builds too, which start with polling off. */
  paused: boolean;
  /** Autopilot builds in progress. */
  builds: number;
  /** Other sessions with a run in progress. */
  sessions: number;
  /** Runs started with POST /api/run. Missing from a dashboard too old to report them. */
  runs?: number;
  /** App charters a model is writing. Missing from a dashboard too old to report them. */
  charters?: number;
}

export interface ActivitySources {
  autopilot?: {
    view(): Pick<AutopilotView, "paused" | "running"> & {
      builds: Pick<AutopilotView["builds"][number], "sessionId">[];
    };
  };
  sessions?: { list(): Pick<SessionSummary, "id" | "status">[] };
  runs?: ReadonlySet<unknown>;
  apps?: { view(): { apps: Pick<AppsView["apps"][number], "writing">[] } };
}

export function readActivity(sources: ActivitySources): Required<Activity> {
  const autopilot = sources.autopilot?.view();
  // A build's agent runs in a session of its own, which counts as the build while builds run. The
  // sessions of builds that are over are listed too, so with none running every session counts.
  const building = new Set(
    autopilot?.running ? autopilot.builds.map((build) => build.sessionId) : [],
  );
  return {
    paused: autopilot?.paused ?? false,
    builds: autopilot?.running ?? 0,
    sessions: (sources.sessions?.list() ?? []).filter(
      (session) => session.status === "running" && !building.has(session.id),
    ).length,
    runs: sources.runs?.size ?? 0,
    charters: (sources.apps?.view().apps ?? []).filter((app) => app.writing).length,
  };
}

/** The work to wait for before a restart, each kind with its count. Empty when idle. */
export function workInProgress(activity: Activity): string[] {
  const { builds, sessions, runs = 0, charters = 0 } = activity;
  const kinds: [number, string][] = [
    [builds, "autopilot build"],
    [sessions, "session"],
    [runs, "API run"],
    [charters, "app charter"],
  ];
  return kinds
    .filter(([count]) => count > 0)
    .map(([count, kind]) => `${count} ${kind}${count === 1 ? "" : "s"}`);
}
