/**
 * A reply's content as its run streams it, kept free of the DOM so it can be tested in Node. It
 * gathers text and images the way the server saves them, so the live reply and the reopened
 * session draw the same thing: the text, then the images in the order they arrived.
 */

/** @typedef {{ mime: string, data: string }} ReplyImage */
/** @typedef {{ text: string, images: ReplyImage[] }} ReplyContent */

/** @returns {ReplyContent} */
export function emptyReply() {
  return { text: "", images: [] };
}

/**
 * The reply after one more run event. A fallback that restarts the reply, because a limit cut it
 * off, clears it for the next model's full answer. Other events that carry no text or image
 * leave it as it was.
 * @param {ReplyContent} reply
 * @param {{ type: string, text?: string, mime?: string, data?: string, restart?: boolean }} event
 * @returns {ReplyContent}
 */
export function addToReply(reply, event) {
  if (event.type === "fallback" && event.restart) return emptyReply();
  if (event.type === "text") return { ...reply, text: reply.text + (event.text ?? "") };
  if (event.type === "image") {
    const image = { mime: event.mime ?? "", data: event.data ?? "" };
    return { ...reply, images: [...reply.images, image] };
  }
  return reply;
}

/** Effort levels as a reply's line names them. */
export const EFFORT_LABELS = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/**
 * The line over a reply: the model that answered, the effort it ran at, and why it ran at that
 * effort when the run said, such as an autopilot build's "goal sized small".
 * @param {string | undefined} label
 * @param {string | null | undefined} effort
 * @param {string} [reason]
 */
export function replyMeta(label, effort, reason) {
  if (!label) return "";
  if (!effort) return label;
  const why = reason ? ` (${reason})` : "";
  return `${label} · ${EFFORT_LABELS[effort] ?? effort} effort${why}`;
}
