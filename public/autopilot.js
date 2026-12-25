/** The Autopilot panel's wording, kept free of the DOM so it can be tested in Node. */

/** @type {Record<string, string>} */
export const STATE_LABELS = {
  drafting: "Drafting goal",
  building: "Building",
  checking: "Running checks",
  reviewing: "In review",
  fixing: "Fixing",
  opening: "Opening PR",
  "pr-open": "PR open",
  merged: "Merged",
  "refine-goal": "Refine goal",
  "needs-you": "Needs you",
  skipped: "Skipped",
};

const ACTIVE = new Set(["drafting", "building", "checking", "reviewing", "fixing", "opening"]);

/**
 * The status light for a build: pulsing for work in progress, filled for an open PR, a warning
 * when it needs you, its goal included, and a hollow ring for an issue it turned down.
 * @param {string} state
 * @returns {"running" | "good" | "warning" | "off"}
 */
export function stateTone(state) {
  if (ACTIVE.has(state)) return "running";
  if (state === "pr-open" || state === "merged") return "good";
  if (state === "needs-you" || state === "refine-goal") return "warning";
  return "off";
}

/**
 * @typedef {object} HandbackAdvice
 * @property {string} decision what you're deciding, in a line
 * @property {{ label: string, detail: string, action?: "ready" }[]} options each with what
 *   picking it means, and "ready" when that only labels the issue ready again
 * @property {number} recommended the index of the option a model recommends
 * @property {string} why
 * @property {string} by the model that laid it out
 */

/**
 * Where an issue handed back to you stands on options: a model still laying them out, ready, or
 * none because no model could, when the panel shows the hand-back as it is. Null for a build that
 * hasn't handed its issue back, or one of an app's goals, which the Apps panel asks about.
 * @param {{ state: string, advice?: HandbackAdvice | null, forApp?: boolean }} build
 * @returns {"waiting" | "ready" | "none" | null}
 */
export function handbackAdvice(build) {
  if (build.forApp || (build.state !== "refine-goal" && build.state !== "needs-you")) return null;
  if (build.advice === undefined) return "waiting";
  return build.advice ? "ready" : "none";
}

/**
 * When a build of an issue labelled ready now would start.
 * @param {{ enabled: boolean, paused: boolean }} view
 * @returns {string}
 */
function nextStart(view) {
  if (!view.enabled) return "once you turn autopilot on";
  if (view.paused) return "once you resume autopilot";
  return "at autopilot's next check that your caps allow";
}

/**
 * What you are asked before a hand-back is labelled ready again: which issue, and that a build
 * nobody watches starts from it.
 * @param {{ issue: number, title: string, repo: string }} build
 * @param {{ enabled: boolean, paused: boolean }} view
 * @returns {string}
 */
export function readyPrompt(build, view) {
  return `Label #${build.issue} ${build.title} “autopilot: ready” as it is?\n\nAn unattended build starts ${nextStart(view)}. It can open a pull request, and merge it if you let autopilot merge in ${build.repo}, without asking you again.`;
}

/**
 * How labelling a hand-back ready from the panel stands, or null when it wasn't asked for.
 * @param {{ relabel?: "asked" | "done" | "refused", handoffError: string | null, noJudge?: string | null }} build
 * @param {{ enabled: boolean, paused: boolean }} view
 * @returns {string | null}
 */
export function readyNote({ relabel, handoffError, noJudge }, view) {
  if (relabel === "refused") return `Not labelled ready: ${handoffError}.`;
  if (relabel === "asked") {
    return handoffError
      ? `Waiting to label it ready: GitHub didn't take it yet (${handoffError}). Autopilot tries again at its next check.`
      : "Labelling it ready on GitHub…";
  }
  if (relabel !== "done") return null;
  return noJudge
    ? "Labelled ready. Its build starts once a model that didn't build it is free to judge it."
    : `Labelled ready. Its build starts ${nextStart(view)}.`;
}

/**
 * @typedef {object} RemovableBuild
 * @property {number} issue
 * @property {string} state
 * @property {string} branch
 * @property {string | null} prUrl
 * @property {"judge" | "build" | null} reuse
 * @property {unknown} pending
 * @property {boolean} cleanup
 */

/**
 * Whether a build can be taken off the list: autopilot is done with it, with no issue update
 * still to make and no worktree still to close. The server checks the same.
 * @param {RemovableBuild} build
 * @returns {boolean}
 */
export function removable(build) {
  return !ACTIVE.has(build.state) && !build.pending && !build.cleanup;
}

/**
 * What you are asked before a build is removed: only the list changes, and a build the next one
 * of its issue would go on from is forgotten.
 * @param {RemovableBuild} build
 * @returns {string}
 */
export function removePrompt(build) {
  const base = `Remove #${build.issue} from this list? Nothing on GitHub changes.`;
  const carriesOn =
    ["refine-goal", "needs-you", "skipped"].includes(build.state) &&
    build.branch !== "" &&
    (!build.prUrl || build.reuse !== null);
  if (!carriesOn) return base;
  return `${base} If it's labelled ready again, its next build starts over instead of going on from ${build.branch}.`;
}

/**
 * @typedef {object} AutopilotView
 * @property {boolean} enabled
 * @property {boolean} paused
 * @property {boolean} checking
 * @property {number | null} lastPollAt
 * @property {string | null} error
 * @property {string[]} repos
 * @property {number} running
 * @property {number} maxRunning
 * @property {number} startedToday
 * @property {number} maxPerDay
 * @property {boolean} [pausedByDamage] whether it's paused only because its saved state was damaged
 * @property {StateDamage | null} [damage]
 */

/**
 * What was wrong with a panel's saved state when the dashboard started.
 * @typedef {object} StateDamage
 * @property {number | "all"} lost how many entries were left out, or all of them
 * @property {boolean} unkept whether the original is still in place
 * @property {string | null} kept where the original was kept
 */

/**
 * What a damaged state file left out and where the original is, or nothing when it was whole.
 * @param {StateDamage | null | undefined} damage
 * @param {"app" | "build"} what
 * @returns {string}
 */
export function damageNote(damage, what) {
  if (!damage) return "";
  const { lost, unkept, kept } = damage;
  let note = `${lost} saved ${what}${lost === 1 ? " was" : "s were"} damaged and left out.`;
  if (lost === "all") note = `The saved list of ${what}s was damaged and left out.`;
  if (lost === 0) note = "Some saved settings were damaged and left out.";
  if (kept) return `${note} The original file is kept as ${kept}.`;
  if (!unkept) return note;
  return `${note} The original file is still in place, and is copied before anything is saved over it.`;
}

/**
 * The panel's status word.
 * @param {AutopilotView} view
 * @returns {string}
 */
export function autopilotStatus(view) {
  if (!view.enabled) return "Off";
  return view.paused ? "Paused" : "On";
}

/**
 * The text under the status: what autopilot does now, and what a damaged state file left out.
 * @param {AutopilotView} view
 * @returns {string}
 */
export function autopilotSummary(view) {
  return `${doingNow(view)} ${damageNote(view.damage, "build")}`.trim();
}

/** @param {AutopilotView} view */
function doingNow(view) {
  const paused = view.pausedByDamage ? "Paused because its saved state was damaged" : "Paused";
  if (!view.enabled && view.paused) {
    return `${paused}: builds asked for from elsewhere wait until you resume. Looking for ready issues is off; turn it on under autopilot in config/switchboard.yaml.`;
  }
  if (!view.enabled) {
    return "Builds issues labelled “autopilot: ready” into pull requests that meet a goal you agree. Turn it on under autopilot in config/switchboard.yaml.";
  }
  if (view.paused) {
    const until = view.pausedByDamage ? " until you resume" : "";
    return `${paused}: no new builds start${until}. Builds in progress finish.`;
  }
  const repos = view.repos.length ? view.repos.join(", ") : "no repos yet";
  return `Watching ${repos} for issues labelled “autopilot: ready”.`;
}

/**
 * When GitHub was last checked.
 * @param {AutopilotView} view
 * @param {number} now
 * @returns {string}
 */
export function lastChecked(view, now) {
  if (view.checking) return "Checking GitHub…";
  if (view.lastPollAt === null) return "Not checked yet.";
  const minutes = Math.floor((now - view.lastPollAt) / 60_000);
  return minutes < 1 ? "Checked just now." : `Checked ${minutes} min ago.`;
}

/**
 * What the panel would draw: the view, how long ago GitHub was checked, and which sessions can
 * be opened. The panel redraws only when this changes, so a focused control isn't replaced.
 * @param {AutopilotView} view
 * @param {number} now
 * @param {string[]} sessionIds
 * @returns {string}
 */
export function renderKey(view, now, sessionIds) {
  return JSON.stringify([view, lastChecked(view, now), sessionIds]);
}

/**
 * Builds against the caps you set in the config, labelled as yours.
 * @param {AutopilotView} view
 * @returns {string}
 */
export function capsText(view) {
  const day = `${view.startedToday} of your ${view.maxPerDay} a day started in the last 24 hours`;
  const full = view.startedToday >= view.maxPerDay ? ", so none start until one ages out" : "";
  return `${view.running} of ${view.maxRunning} running. ${day}${full}.`;
}
