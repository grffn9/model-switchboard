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
