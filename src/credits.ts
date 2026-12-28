import { providerHeadroom } from "model-backends";
import type { Account, CreditUse, LimitUsage, LiveUsageSource } from "./types.ts";

/** The providers that report a prepaid credit balance, which pays once a plan window is used up. */
export const CREDIT_SOURCES: readonly LiveUsageSource[] = ["codex"];

/**
 * How long a plan last known to have quota left is trusted while its provider can't be read, on an
 * account that may not spend credits. Usage is read about once a minute while the dashboard is in
 * use, and a rate limit backs that off to 30 minutes at most unless the provider asks for longer,
 * so an hour rides out a short outage. It is well under the shortest plan window, 5 hours, to
 * limit how much of one can go unseen. `stopNote` in public/limits.js names it.
 */
export const READING_TRUST_MS = 60 * 60_000;

/** Whether an account's provider would go on to a credit balance once its plan is used up. */
export function hasCredits(account: Account): boolean {
  return account.liveUsage !== undefined && CREDIT_SOURCES.includes(account.liveUsage.source);
}

/**
 * What an account's provider limits leave to route with. Headroom is plan quota only, so it is 0
 * once a window is used up, whatever the balance. Credits are real money, so they are spent only
 * when the account opted in and the latest read succeeded and shows some left. A missing, zero or
 * unreadable balance, or one from before a failed read, counts as none.
 */
export function creditUse(
  limits: LimitUsage[],
  optedIn: boolean,
  latestReadFailed: boolean,
): { headroom: number; credits: CreditUse } {
  const own = limits.filter((limit) => limit.model === undefined);
  const balance = own.find((limit) => limit.window === "balance");
  const hasPlanWindow = own.some((limit) => limit.window !== "balance");
  // With a balance and no plan window, every call would spend credits, so no plan quota is left.
  const headroom = balance && !hasPlanWindow ? 0 : providerHeadroom(limits);
  if (!optedIn) return { headroom, credits: "off" };
  const creditsLeft = !latestReadFailed && balance !== undefined && balance.limit > 0;
  return { headroom, credits: headroom <= 0 && creditsLeft ? "spending" : "standby" };
}

/**
 * Whether a limit's window has reset since it was read, so its numbers say nothing about the new
 * window. One read after the reset time it came with counts as current: the provider was asked
 * then, and still gave those numbers.
 */
export function hasReset(limit: LimitUsage, checkedAt: number | null, now: number): boolean {
  if (limit.resetsAt === null || limit.resetsAt > now) return false;
  return checkedAt !== null && checkedAt < limit.resetsAt;
}

/**
 * When a used-up plan has quota again: once its last used-up window resets, or Infinity when the
 * provider gave no reset time, so that only a new reading can tell.
 */
export function planBackAt(limits: LimitUsage[]): number {
  const usedUp = limits.filter(
    (limit) => limit.model === undefined && limit.window !== "balance" && limit.remaining <= 0,
  );
  if (!usedUp.length) return Infinity;
  return Math.max(...usedUp.map((limit) => limit.resetsAt ?? Infinity));
}
