import { EFFORTS, nearestEffort } from "model-backends";
import type { Backend, Effort } from "model-backends";
import type { Complexity, Priority } from "./types.ts";

const BY_COMPLEXITY: Record<Complexity, Effort> = { 1: "low", 2: "medium", 3: "high" };
const PRIORITY_STEP: Record<Priority, number> = { balanced: 0, quality: 1, cheap: -1, fast: -1 };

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
