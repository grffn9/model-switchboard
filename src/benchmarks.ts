import { modelKey } from "./pricing.ts";
import { redactKey } from "./redact.ts";
import { EFFORTS } from "./types.ts";
import type { CandidateBenchmark, Effort, RoutedBackend } from "./types.ts";

/**
 * Artificial Analysis's free model list: its Intelligence Index and measured speed for each
 * model. It needs a free key, sent in the x-api-key header.
 */
export const ARTIFICIAL_ANALYSIS_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
export const ARTIFICIAL_ANALYSIS_SITE = "https://artificialanalysis.ai";
export const BENCHMARK_KEY_ENV = "ARTIFICIAL_ANALYSIS_API_KEY";

/** The free tier allows 100 reads a day, so a list longer than this many pages is cut short. */
const MAX_PAGES = 10;

/** One model as Artificial Analysis measured it, at the effort its name gives. */
export interface Benchmark extends CandidateBenchmark {
  /** Its speed against every model on the list, from 0 (slowest) to 10 (fastest). */
  speed: number | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const positive = (value: unknown): number | null => {
  const number = typeof value === "number" ? value : NaN;
  return Number.isFinite(number) && number > 0 ? number : null;
};

/**
 * The effort a model was measured at, from the first part of the brackets that end its name, as
 * in "Claude Fable 5.2 (Max, Default Fallback)" or "Gemini 4 Neon (xhigh)".
 */
export function effortInName(name: string): Effort | null {
  const brackets = /\(([^)]*)\)\s*$/.exec(name);
  const first = brackets?.[1]?.split(",")[0]?.trim().toLowerCase().replace(/[\s-]/g, "");
  return EFFORTS.find((effort) => effort === first) ?? null;
}

/** A model id without "thinking", which names a mode of the model rather than another model. */
const baseKey = (model: string) =>
  modelKey(model)
    .split("-")
    .filter((word) => word !== "thinking")
    .join("-");

interface Entry extends Omit<Benchmark, "speed"> {
  key: string;
}

export interface BenchmarkPage {
  entries: Entry[];
  hasMore: boolean;
}

/** Reads one page of the free model list. Models with neither an index nor a speed are left out. */
export function parseArtificialAnalysis(body: unknown): BenchmarkPage {
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  const entries: Entry[] = [];
  for (const model of data) {
    if (!isRecord(model) || typeof model.slug !== "string" || typeof model.name !== "string") {
      continue;
    }
    const effort = effortInName(model.name);
    let key = baseKey(model.slug);
    // A slug that ends in the effort names the same model as one without it.
    if (effort && key.endsWith(`-${effort}`)) key = key.slice(0, -effort.length - 1);
    const intelligence = isRecord(model.evaluations)
      ? positive(model.evaluations.artificial_analysis_intelligence_index)
      : null;
    const tokensPerSecond = isRecord(model.performance_v3)
      ? positive(model.performance_v3.mean_output_tokens_per_second)
      : null;
    if (intelligence === null && tokensPerSecond === null) continue;
    entries.push({ key, name: model.name, effort, intelligence, tokensPerSecond });
  }
  const pagination = isRecord(body) && isRecord(body.pagination) ? body.pagination : {};
  return { entries, hasMore: pagination.has_more === true };
}

/** Each entry's speed as its rank among every measured speed, from 0 to 10. */
function withSpeeds(entries: Entry[]): Benchmark[] {
  const speeds = entries
    .map((entry) => entry.tokensPerSecond)
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  const rank = (value: number) => {
    if (speeds.length < 2) return 5;
    const below = speeds.filter((speed) => speed < value).length;
    return Math.round((100 * below) / (speeds.length - 1)) / 10;
  };
  return entries.map(({ name, effort, intelligence, tokensPerSecond }) => ({
    name,
    effort,
    intelligence,
    tokensPerSecond,
    speed: tokensPerSecond === null ? null : rank(tokensPerSecond),
  }));
}

const effortRank = (effort: Effort | null) => (effort ? EFFORTS.indexOf(effort) : -1);

/**
 * Of a model's measured variants, the one that fits a backend best: the highest effort the
 * backend accepts, else the one measured with no effort named, else the highest measured.
 */
export function pickVariant(
  variants: Benchmark[],
  efforts: readonly Effort[] = [],
): Benchmark | null {
  const byEffort = [...variants].sort((a, b) => effortRank(b.effort) - effortRank(a.effort));
  return (
    byEffort.find((variant) => variant.effort && efforts.includes(variant.effort)) ??
    byEffort.find((variant) => variant.effort === null) ??
    byEffort[0] ??
    null
  );
}

export type BenchmarkState = "no-key" | "ok" | "error" | "waiting";

export interface BenchmarkStatus {
  state: BenchmarkState;
  /** When the list was last read. */
  checkedAt: number | null;
  /** Why the last read failed. */
  error: string | null;
  models: number;
  /** The highest Intelligence Index on the list, to read the others against. */
  topIntelligence: number | null;
}

export interface BenchmarkOptions {
  fetch?: typeof fetch;
  now?: () => number;
  /** The key, read on each refresh so a key saved later applies without a restart. */
  apiKey?: () => string | undefined;
  /** How long a read list stays fresh. */
  ttlMs?: number;
  /** How long to wait after a failed read before trying again. */
  retryMs?: number;
  timeoutMs?: number;
}

/**
 * Benchmarks from Artificial Analysis, read at most once a day: each model's Intelligence Index,
 * which sums up nine evaluations, and its measured output speed. Without a key there are none,
 * and routing keeps to the config's own skills and speeds.
 */
export class Benchmarks {
  private variants = new Map<string, Benchmark[]>();
  private count = 0;
  private top: number | null = null;
  private checkedAt: number | null = null;
  private failedAt: number | null = null;
  private error: string | null = null;
  private pending: Promise<void> | null = null;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly apiKey: () => string | undefined;
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly timeoutMs: number;

  constructor(options: BenchmarkOptions = {}) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.apiKey = options.apiKey ?? (() => process.env[BENCHMARK_KEY_ENV]);
    this.ttlMs = options.ttlMs ?? 24 * 60 * 60_000;
    this.retryMs = options.retryMs ?? 60 * 60_000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private key(): string {
    return this.apiKey()?.trim() ?? "";
  }

  /** Reads the list when it is stale and a key is set. A failure keeps the last list. */
  async refresh(): Promise<void> {
    if (!this.key()) return;
    const now = this.now();
    if (this.checkedAt !== null && now - this.checkedAt < this.ttlMs) return;
    if (this.failedAt !== null && now - this.failedAt < this.retryMs) return;
    this.pending ??= this.read().finally(() => {
      this.pending = null;
    });
    await this.pending;
  }

  private async read(): Promise<void> {
    const key = this.key();
    try {
      const entries: Entry[] = [];
      let complete = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const url = new URL(ARTIFICIAL_ANALYSIS_URL);
        if (page > 1) url.searchParams.set("page", String(page));
        const response = await this.fetch(url, {
          headers: { "x-api-key": key },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.status === 401) throw new Error("Artificial Analysis turned down the key");
        if (response.status === 429)
          throw new Error("Artificial Analysis's daily limit is used up");
        if (!response.ok) throw new Error(`Artificial Analysis answered HTTP ${response.status}`);
        // The parser's error quotes a piece of a reply that isn't JSON, so the key goes first.
        const text = redactKey(await response.text(), key);
        const result = parseArtificialAnalysis(JSON.parse(text));
        entries.push(...result.entries);
        if (!result.hasMore) {
          complete = true;
          break;
        }
      }
      // Part of the list would drop models and skew the speed ranks and top index, so a list cut
      // short counts as a failed read and the last whole one stays.
      if (!complete) {
        throw new Error(`Artificial Analysis listed more than ${MAX_PAGES} pages`);
      }
      if (!entries.length) throw new Error("Artificial Analysis listed no models");
      const variants = new Map<string, Benchmark[]>();
      const measured = withSpeeds(entries);
      entries.forEach((entry, index) => {
        const list = variants.get(entry.key) ?? [];
        list.push(measured[index] as Benchmark);
        variants.set(entry.key, list);
      });
      const indexes = measured
        .map((entry) => entry.intelligence)
        .filter((value): value is number => value !== null);
      this.variants = variants;
      this.count = entries.length;
      this.top = indexes.length ? Math.max(...indexes) : null;
      this.checkedAt = this.now();
      this.failedAt = null;
      this.error = null;
    } catch (error) {
      this.failedAt = this.now();
      // fetch quotes a key it can't send, such as one with a line break in it.
      this.error = redactKey(error instanceof Error ? error.message : String(error), key);
    }
  }

  /**
   * A backend's benchmark: its benchmarkModel's, else its model's, in the variant that fits it.
   * A name that ends in an effort, such as gpt-6-2-astra-xhigh, finds the model listed without
   * it, at that effort when it was measured there; the exact name is tried first, so a model
   * whose own name ends that way still matches. Null when Artificial Analysis does not list it.
   */
  get(backend: Pick<RoutedBackend, "model" | "efforts" | "benchmarkModel">): Benchmark | null {
    const key = baseKey(backend.benchmarkModel ?? backend.model);
    const exact = this.variants.get(key);
    if (exact) return pickVariant(exact, backend.efforts);
    const named = EFFORTS.find((effort) => key.endsWith(`-${effort}`));
    const variants = named && this.variants.get(key.slice(0, -named.length - 1));
    if (!variants) return null;
    return (
      variants.find((variant) => variant.effort === named) ?? pickVariant(variants, backend.efforts)
    );
  }

  status(): BenchmarkStatus {
    let state: BenchmarkState;
    if (this.checkedAt !== null) state = "ok";
    else if (!this.key()) state = "no-key";
    else if (this.error) state = "error";
    else state = "waiting";
    return {
      state,
      checkedAt: this.checkedAt,
      // A list that was read stays in use after a failed re-read, which is still worth saying.
      error: this.key() ? this.error : null,
      models: this.count,
      topIntelligence: this.top,
    };
  }
}
