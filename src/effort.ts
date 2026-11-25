import { EFFORTS } from "./types.ts";
import type { Backend, Complexity, Effort, Priority } from "./types.ts";

/** Where a model id names its effort level, as in agy's "gemini-3.8-flash-{effort}". */
export const EFFORT_SLOT = "{effort}";

const BY_COMPLEXITY: Record<Complexity, Effort> = { 1: "low", 2: "medium", 3: "high" };
const PRIORITY_STEP: Record<Priority, number> = { balanced: 0, quality: 1, cheap: -1, fast: -1 };

/** The accepted level closest to the target. Halfway between two, the cheaper one wins. */
function nearest(accepted: Effort[], target: number): Effort {
  let best = accepted[0] as Effort;
  for (const level of accepted) {
    const distance = Math.abs(EFFORTS.indexOf(level) - target);
    if (distance < Math.abs(EFFORTS.indexOf(best) - target)) best = level;
  }
  return best;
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
  if (!backend.efforts.length) return undefined;
  const target =
    requested && requested !== "auto"
      ? EFFORTS.indexOf(requested)
      : EFFORTS.indexOf(BY_COMPLEXITY[complexity]) + PRIORITY_STEP[priority];
  return nearest(backend.efforts, target);
}

/**
 * The model id to request, and the effort still to send as a setting. A model id with an
 * {effort} slot carries the level itself, so nothing is left to send.
 */
export function applyEffort(
  backend: Backend,
  effort: Effort | undefined,
): { model: string; effort?: Effort } {
  if (!backend.model.includes(EFFORT_SLOT)) {
    return effort ? { model: backend.model, effort } : { model: backend.model };
  }
  const level = effort ?? (chooseEffort(backend, 1, "balanced") as Effort);
  return { model: backend.model.replaceAll(EFFORT_SLOT, level) };
}
