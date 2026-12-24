import type { CallRecord, TokenUsage, UsageLedger } from "model-backends";
import type { Account, FailureKind, RoutedBackend } from "./types.ts";

/** Failures that stop a call already running, which the provider may still bill. */
export const CUT_OFF: FailureKind[] = ["cancelled", "timeout"];

/** Calls whose cost the ledger can't give in full, out of those billed against a budget. */
export interface CostGaps {
  /** Cut off before the provider reported any usage, so nothing is counted for them. */
  unknown: number;
  /** Cut off after the provider reported some usage, so only that much is counted. */
  partial: number;
}

/** Whether calls to a backend cost money: it has a price, or it is an API model with none known. */
export function isBilled(backend: RoutedBackend, account: Account): boolean {
  if (backend.price.input > 0 || backend.price.output > 0) return true;
  return backend.fromProvider === true && account.kind === "api";
}

/** A reported cache count, kept between none and the input tokens it can be part of. */
const within = (count: number | undefined, input: number): number =>
  Math.max(0, Math.min(count ?? 0, input));

/**
 * What a call costs in USD: at the long-context rates for all its tokens if its input is long.
 * Input written to or read from the prompt cache, which is part of the input, costs its own rate
 * where the backend states one for that size of request, and the full input rate where it doesn't.
 *
 * Each input token is charged once. OpenAI documents its read and written counts as separate for
 * the Responses API only, so where they can't both fit in the input, a token in both counts as
 * written: the dearer rate, so a budget isn't overspent.
 */
export function callCost(
  { price, cachedInputPrice, cacheWritePrice, longContextPrice }: RoutedBackend,
  usage: TokenUsage,
): number {
  const rates =
    longContextPrice && usage.inputTokens > longContextPrice.above
      ? longContextPrice
      : { ...price, cachedInput: cachedInputPrice, cacheWrite: cacheWritePrice };
  // Without a rate of its own, written or cached input is left in the full-price input.
  const written =
    rates.cacheWrite === undefined ? 0 : within(usage.cacheWriteTokens, usage.inputTokens);
  const cached =
    rates.cachedInput === undefined
      ? 0
      : within(usage.cachedInputTokens, usage.inputTokens - written);
  return (
    ((usage.inputTokens - written - cached) * rates.input +
      written * (rates.cacheWrite ?? 0) +
      cached * (rates.cachedInput ?? 0) +
      usage.outputTokens * rates.output) /
    1_000_000
  );
}

/** What is missing from a billed call's recorded cost, or null when all of it is known. */
export function costGap(call: CallRecord): keyof CostGaps | null {
  if (CUT_OFF.some((kind) => kind === call.status)) return "unknown";
  if (call.status !== "partial") return null;
  return call.estimated ? "unknown" : "partial";
}

/** Every call the ledger has recorded since a time, newest first. */
export function callsSince(ledger: UsageLedger, since: number): CallRecord[] {
  // The ledger reads back only its latest calls, so read further until they reach that time.
  for (let size = 500; ; size *= 4) {
    const calls = ledger.recent(size);
    const oldest = calls.at(-1);
    if (calls.length < size || !oldest || oldest.ts < since) {
      return calls.filter((call) => call.ts >= since);
    }
  }
}
