import { EFFORTS, nearestEffort } from "model-backends";
import type { Backend, Effort } from "model-backends";
import type { Complexity, GoalSize, Priority } from "./types.ts";

const BY_COMPLEXITY: Record<Complexity, Effort> = { 1: "low", 2: "medium", 3: "high" };
const PRIORITY_STEP: Record<Priority, number> = { balanced: 0, quality: 1, cheap: -1, fast: -1 };
const BY_SIZE: Record<GoalSize, Effort> = { small: "low", medium: "medium", large: "high" };

/** The highest effort a fix round is raised to: max costs too much to reach for by default. */
const FIX_CEILING = EFFORTS.indexOf("xhigh");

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
  const wanted =
    requested && requested !== "auto"
      ? requested
      : (EFFORTS[EFFORTS.indexOf(BY_COMPLEXITY[complexity]) + PRIORITY_STEP[priority]] as Effort);
  return nearestEffort(backend, wanted);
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
