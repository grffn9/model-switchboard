import type { RoutedBackend } from "./types.ts";

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
}

/** A model's list price and where it came from. */
export interface ListPrice extends Price {
  source: "openrouter" | "config";
}

/** OpenRouter's public model list: every model's per-token price, no key needed. */
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * A model id reduced to the words that name it, so "claude-fable-5-2", "claude-fable-5.2" and
 * OpenRouter's "anthropic/claude-fable-5.2" line up. An {effort} slot, as in agy's ids, names
 * no model, so it is dropped.
 */
export function modelKey(model: string): string {
  const name = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  return name
    .toLowerCase()
    .replace(/\{effort\}/g, "")
    .split(/[\s._-]+/)
    .filter(Boolean)
    .join("-");
}

/** The model a "thinking" variant runs, such as agy's claude-opus-4-6-thinking. */
const withoutThinking = (key: string) =>
  key
    .split("-")
    .filter((word) => word !== "thinking")
    .join("-");

/**
 * Reads OpenRouter's model list into list prices by model key. Variants such as ":batch" and
 * aliases such as "~anthropic/claude-fable-latest" are left out: they are not the model's own
 * price. Prices come per token and are kept per million.
 */
export function parseOpenRouterModels(body: unknown): Map<string, Price> {
  const prices = new Map<string, Price>();
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !isRecord(entry.pricing)) continue;
    if (entry.id.includes(":") || entry.id.startsWith("~")) continue;
    const input = Number(entry.pricing.prompt) * 1e6;
    const output = Number(entry.pricing.completion) * 1e6;
    // Negative prices mark a router whose price depends on the model it picks.
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue;
    if (input === 0 && output === 0) continue;
    const key = modelKey(entry.id);
    if (!prices.has(key)) prices.set(key, { input, output });
  }
  return prices;
}

/** Input and output in the ratio a typical reply uses them: a token out for every three in. */
export function blendedPrice(price: Price): number {
  return (price.input + 3 * price.output) / 4;
}

export interface PriceListOptions {
  fetch?: typeof fetch;
  now?: () => number;
  /** How long a read list stays fresh. */
  ttlMs?: number;
  /** How long to wait after a failed read before trying again. */
  retryMs?: number;
  timeoutMs?: number;
}

/**
 * Model list prices from OpenRouter, read at most once a day. They tell routing how heavy each
 * model is, also for subscriptions, where a list price is the only public measure of that. The
 * config's own prices are the fallback when the list can't be read or doesn't have a model.
 */
export class PriceList {
  private prices = new Map<string, Price>();
  private checkedAt: number | null = null;
  private failedAt: number | null = null;
  private pending: Promise<void> | null = null;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly timeoutMs: number;

  constructor(options: PriceListOptions = {}) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? 24 * 60 * 60_000;
    this.retryMs = options.retryMs ?? 60 * 60_000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  /** Reads the list when it is stale. A failure keeps the last list and waits before retrying. */
  async refresh(): Promise<void> {
    const now = this.now();
    if (this.checkedAt !== null && now - this.checkedAt < this.ttlMs) return;
    if (this.failedAt !== null && now - this.failedAt < this.retryMs) return;
    this.pending ??= this.read().finally(() => {
      this.pending = null;
    });
    await this.pending;
  }

  private async read(): Promise<void> {
    try {
      // No key and nothing about you: this is OpenRouter's public list.
      const response = await this.fetch(OPENROUTER_MODELS_URL, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const prices = parseOpenRouterModels(await response.json());
      if (!prices.size) throw new Error("no prices in the list");
      this.prices = prices;
      this.checkedAt = this.now();
      this.failedAt = null;
    } catch {
      this.failedAt = this.now();
    }
  }

  /**
   * The list price of a model id, or null when the list doesn't have it. A "thinking" variant
   * the list doesn't name has its model's price.
   */
  get(model: string): Price | null {
    const key = modelKey(model);
    return this.prices.get(key) ?? this.prices.get(withoutThinking(key)) ?? null;
  }
}

/**
 * A backend's list price: OpenRouter's for its model, else the config's price for the backend,
 * else the config's price for another backend with the same model, such as a Claude API backend
 * pricing the model a subscription runs. Null when nothing prices it.
 */
export function listPriceFor(
  backend: RoutedBackend,
  backends: RoutedBackend[],
  prices?: PriceList,
): ListPrice | null {
  const live = prices?.get(backend.model);
  if (live) return { ...live, source: "openrouter" };
  const priced = (candidate: RoutedBackend) =>
    candidate.price.input > 0 || candidate.price.output > 0;
  if (priced(backend)) return { ...backend.price, source: "config" };
  const key = withoutThinking(modelKey(backend.model));
  const same = backends.find(
    (other) => priced(other) && withoutThinking(modelKey(other.model)) === key,
  );
  return same ? { ...same.price, source: "config" } : null;
}
