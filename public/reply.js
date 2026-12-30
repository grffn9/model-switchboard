/**
 * A reply's content as its run streams it, kept free of the DOM so it can be tested in Node. It
 * gathers text and images the way the server saves them, so the live reply and the reopened
 * session draw the same thing: the text, then the images in the order they arrived.
 */

import { plainText } from "./markdown.js";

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

/** How long a draw waits when no frame comes, as in a hidden tab. */
const NO_FRAME_MS = 250;

/**
 * Draws at most once a frame, however often it's asked to, as drawing a long reply again for every
 * piece of it can freeze the page. A hidden tab gets no frames, so there a timer draws instead.
 * `flush` draws at once if a draw is waiting, for when what comes next has to follow it.
 * @param {() => void} draw
 */
export function oncePerFrame(draw) {
  let waiting = false;
  let frame = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const flush = () => {
    if (!waiting) return;
    waiting = false;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    draw();
  };
  const ask = () => {
    if (waiting) return;
    waiting = true;
    frame = requestAnimationFrame(flush);
    timer = setTimeout(flush, NO_FRAME_MS);
  };
  return { ask, flush };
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

/**
 * What a screen reader is told when a reply ends: all of its words, or why it isn't complete. The
 * part of an incomplete reply that did arrive is left in the conversation, not read out.
 * @param {{ content?: string, label?: string, error?: string, images?: ReplyImage[] }} message
 */
export function replyAnnouncement({ content = "", label, error, images = [] }) {
  if (error) return `Reply not completed: ${error}`;
  let text = content;
  try {
    text = plainText(content);
  } catch {
    // Shown as plain text too when it can't be drawn as Markdown.
  }
  const count = images.length;
  const pictures = count ? `${count} image${count === 1 ? "" : "s"}` : "";
  const said = [text.trim(), pictures].filter(Boolean).join("\n") || "no text";
  return `${label ?? "The model"} replied: ${said}`;
}

/**
 * A recent call's effort as the Recent calls table shows it, with a tooltip for anything a
 * level alone doesn't explain. Never a guess: a call made before efforts were kept says so.
 * @param {{ effort?: string | null, effortKnown?: boolean }} call
 * @returns {{ text: string, title: string }}
 */
export function callEffortText(call) {
  if (!call.effortKnown) {
    return { text: "Unknown", title: "Not recorded: made before efforts were kept" };
  }
  if (call.effort === "default") {
    return {
      text: "Default",
      title: "Turned the level down, so it ran at the model's own default",
    };
  }
  if (!call.effort) return { text: "No setting", title: "This model has no effort setting" };
  return { text: EFFORT_LABELS[call.effort] ?? call.effort, title: "" };
}
