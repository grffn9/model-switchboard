import { EFFORTS, nearestEffort } from "model-backends";
import type { Backend, Effort } from "model-backends";
import type { Complexity, GoalSize, Priority } from "./types.ts";

const BY_COMPLEXITY: Record<Complexity, Effort> = { 1: "low", 2: "medium", 3: "high" };
const PRIORITY_STEP: Record<Priority, number> = { balanced: 0, quality: 1, cheap: -1, fast: -1 };
const BY_SIZE: Record<GoalSize, Effort> = { small: "low", medium: "medium", large: "high" };

/** The highest effort a fix round is raised to: max costs too much to reach for by default. */
const FIX_CEILING = EFFORTS.indexOf("xhigh");

/**
 * Roughly how many tokens a reply takes at each level, next to medium. These are fixed weights
 * for scoring, not measurements, so they are never shown as usage. `npm run efforts` sets them
 * beside what real calls wrote.
 */
export const TOKENS: Record<Effort, number> = {
  none: 0.4,
  minimal: 0.45,
  low: 0.5,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 5,
};

/** The effort a prompt calls for, before any model clamps it: the user's choice, or a match. */
function wantedEffort(
  complexity: Complexity,
  priority: Priority,
  requested?: Effort | "auto",
): Effort {
  return requested && requested !== "auto"
    ? requested
    : (EFFORTS[EFFORTS.indexOf(BY_COMPLEXITY[complexity]) + PRIORITY_STEP[priority]] as Effort);
}

/**
 * The effort to run a backend at: the one the user chose, otherwise one matched to the prompt's
 * complexity and the user's priority. Either way it is clamped to a level the model accepts.
 */
export function chooseEffort(
  backend: Backend,
  complexity: Complexity,
  priority: Priority,
  requested?: Effort | "auto",
): Effort | undefined {
  return nearestEffort(backend, wantedEffort(complexity, priority, requested));
}

/**
 * How much more a backend writes at the effort it would run at than at the one the prompt calls
 * for: 1 at that level, and above 1 when its levels start higher. When they stop lower it is
 * below 1 under Fastest and Save quota, and 1 otherwise, since thinking less than the prompt
 * needs is no saving there. A model with no effort setting counts as 1, so it neither wins nor
 * loses on effort.
 */
export function effortLoad(
  backend: Backend,
  complexity: Complexity,
  priority: Priority,
  requested?: Effort | "auto",
): number {
  const wanted = wantedEffort(complexity, priority, requested);
  const load = TOKENS[nearestEffort(backend, wanted) ?? wanted] / TOKENS[wanted];
  return PRIORITY_STEP[priority] < 0 ? load : Math.max(1, load);
}

/** The effort the first turn of a planned goal's build runs at, before the model clamps it. */
export function sizeEffort(size: GoalSize): Effort {
  return BY_SIZE[size];
}

/**
 * The effort a fix round runs at: the next level above `current` that the model takes, but no
 * higher than xhigh, so never max. It stays at `current` when there is no such level, and is
 * never lowered.
 */
export function raiseEffort(efforts: readonly Effort[], current: Effort): Effort {
  const at = EFFORTS.indexOf(current);
  const next = EFFORTS.find(
    (level, index) => index > at && index <= FIX_CEILING && efforts.includes(level),
  );
  return next ?? current;
}
