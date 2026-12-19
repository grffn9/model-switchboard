// Wording for the tokens builds and apps used. The numbers are only what the providers reported;
// calls that reported nothing are counted, never guessed at.

/**
 * @typedef {object} TokenCounts
 * @property {number} calls
 * @property {number} unreported
 * @property {number} inputTokens
 * @property {number} cachedInputTokens
 * @property {number} cacheWriteTokens
 * @property {number} outputTokens
 * @property {number} reasoningTokens
 * @property {number | null} costUsd
 * @property {number | null} credits
 * @typedef {TokenCounts & { stages: (TokenCounts & { stage: string })[] }} TokenSummary
 */

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const count = (value) => compact.format(value);
const calls = (value) => `${value} call${value === 1 ? "" : "s"}`;

/** One set of counts as a line, such as "1.2M in · 800K cached · 45.6K out". */
function line(counts) {
  const parts = [`${count(counts.inputTokens)} in`];
  if (counts.cachedInputTokens) parts.push(`${count(counts.cachedInputTokens)} cached`);
  if (counts.cacheWriteTokens) parts.push(`${count(counts.cacheWriteTokens)} written to cache`);
  parts.push(`${count(counts.outputTokens)} out`);
  if (counts.reasoningTokens) parts.push(`${count(counts.reasoningTokens)} reasoning`);
  if (counts.credits !== null) parts.push(`${counts.credits.toFixed(2)} AI credits`);
  if (counts.costUsd !== null) parts.push(`$${counts.costUsd.toFixed(2)} reported cost`);
  return parts.join(" · ");
}

/**
 * The tokens in all, or null when no call has reported any.
 * @param {TokenSummary | null} summary
 * @returns {string | null}
 */
export function tokensText(summary) {
  if (!summary || !summary.calls) return null;
  return line(summary);
}

/**
 * Says how many calls reported no usage, so the numbers leave them out. Null when none did.
 * @param {TokenSummary | null} summary
 * @returns {string | null}
 */
export function tokensNote(summary) {
  if (!summary?.unreported) return null;
  if (!summary.calls) return "No call reported its usage, so there are no numbers.";
  const one = summary.unreported === 1;
  return `${calls(summary.unreported)} reported no usage, so ${one ? "it isn't" : "they aren't"} counted.`;
}

/**
 * A line for each stage, in the order it went through them.
 * @param {TokenSummary} summary
 * @returns {{ stage: string, text: string }[]}
 */
export function stageLines(summary) {
  return summary.stages.map((stage) => {
    if (!stage.calls) return { stage: stage.stage, text: "no usage reported" };
    const missing = stage.unreported ? ` (${calls(stage.unreported)} reported none)` : "";
    return { stage: stage.stage, text: line(stage) + missing };
  });
}

/**
 * The tokens as elements, made with `el(tag, className, text)`: the total, opening to a line per
 * stage when it has a `fold`, and how many calls reported nothing. Null when there is nothing to
 * say. `fold` is the breakdown's key in its panel, so a redraw can keep it open and focused.
 * @param {(tag: string, className?: string, text?: string) => HTMLElement} el
 * @param {TokenSummary | null} summary
 * @param {string | null} fold
 * @returns {HTMLElement | null}
 */
export function tokensBlock(el, summary, fold) {
  const text = tokensText(summary);
  const note = tokensNote(summary);
  if (!summary || (!text && !note)) return null;
  const block = el("div", "footnote build-tokens");
  if (text && fold && summary.stages.length) {
    const details = el("details", "token-details");
    details.dataset.fold = fold;
    const total = el("summary", "", `Tokens: ${text}`);
    total.dataset.focus = fold;
    details.append(total);
    const list = el("ul", "token-stages");
    for (const { stage, text: counts } of stageLines(summary)) {
      const item = el("li");
      item.append(el("span", "token-stage", stage), ` ${counts}`);
      list.append(item);
    }
    details.append(list);
    block.append(details);
  } else if (text) {
    block.append(el("p", "token-total", `Tokens: ${text}`));
  }
  if (note) block.append(el("p", "muted", note));
  return block;
}
