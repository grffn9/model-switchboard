/** Where the benchmarks come from. Their terms ask for a visible credit with this link. */
export const ARTIFICIAL_ANALYSIS_SITE = "https://artificialanalysis.ai";

/** A benchmark in a few words, such as "Intelligence Index 62 at max effort, 180 tokens/s". */
export function benchmarkSummary(benchmark) {
  if (!benchmark) return "";
  const parts = [];
  if (benchmark.intelligence !== null) {
    const at = benchmark.effort ? ` at ${benchmark.effort} effort` : "";
    parts.push(`Intelligence Index ${Math.round(benchmark.intelligence * 10) / 10}${at}`);
  }
  if (benchmark.tokensPerSecond !== null) {
    parts.push(`${Math.round(benchmark.tokensPerSecond)} tokens/s`);
  }
  return parts.join(", ");
}

function ago(ms, now) {
  const minutes = Math.round((now - ms) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 2880) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

/**
 * The line under the backends that says where benchmarks come from, or why there are none. The
 * words go before and after a link to Artificial Analysis. Null when the server has no benchmarks.
 */
export function benchmarkNote(status, now = Date.now()) {
  if (!status) return null;
  if (status.state === "no-key") {
    return {
      before: "No benchmark scores yet. Add a free key from ",
      after: " to .env as ARTIFICIAL_ANALYSIS_API_KEY.",
    };
  }
  if (status.state === "waiting") return { before: "Reading benchmarks from ", after: "…" };
  if (status.state === "error") {
    return { before: "Benchmarks from ", after: ` could not be read: ${status.error}.` };
  }
  const failed = status.error ? ` The last re-read failed: ${status.error}.` : "";
  return {
    before: `Intelligence Index and speed of ${status.models} models from `,
    after: `, read ${ago(status.checkedAt, now)}.${failed}`,
  };
}
