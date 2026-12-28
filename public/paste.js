/** Turning a paste or a drop into attachments, kept free of the DOM so it can be tested in Node. */

/** Short extensions for image types whose subtype isn't one. */
const EXTENSIONS = { "image/jpeg": "jpg", "image/svg+xml": "svg" };

/**
 * A name not in `taken`: "Pasted image.png", then "Pasted image 2.png" and so on.
 * @param {string} type
 * @param {Set<string>} taken
 */
function freshName(type, taken) {
  const extension = EXTENSIONS[type] ?? type.split("/")[1];
  for (let count = 1; ; count++) {
    const name = `Pasted image${count > 1 ? ` ${count}` : ""}.${extension}`;
    if (!taken.has(name)) return name;
  }
}

/** The name browsers give an image that came from the clipboard rather than a file. */
const GENERIC_NAME = /^(image\.\w+)?$/i;

/**
 * The images a paste should attach. A copied image file keeps its name; a screenshot, which the
 * browser calls "image.png", gets one apart from `taken` (the names already attached). A paste
 * that carries text attaches nothing, so copying from Office, which adds a picture of the text,
 * still pastes as text.
 * @param {{ files: ArrayLike<File>, getData(type: string): string }} clipboard
 * @param {string[]} taken
 * @returns {File[]}
 */
export function pastedImages(clipboard, taken) {
  if (clipboard.getData("text/plain")) return [];
  const names = new Set(taken);
  return Array.from(clipboard.files)
    .filter((file) => file.type.startsWith("image/"))
    .map((file) => {
      if (!GENERIC_NAME.test(file.name)) return file;
      const name = freshName(file.type, names);
      names.add(name);
      return new File([file], name, { type: file.type });
    });
}

/**
 * The files a drop should attach: every dropped file, the same as picking them with Attach, but
 * not folders, which a browser hands over as empty files that cannot be read. Dropped text or a
 * link carries no files, so it attaches nothing.
 * @param {{ files: ArrayLike<File>, items?: ArrayLike<{ kind: string, webkitGetAsEntry?(): { isDirectory: boolean } | null }> }} transfer
 * @returns {File[]}
 */
export function droppedFiles(transfer) {
  // Browsers list a drop's files in the same order as its file items.
  const entries = Array.from(transfer.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.webkitGetAsEntry?.());
  return Array.from(transfer.files).filter((_, index) => !entries[index]?.isDirectory);
}

/**
 * Whether a drag carries files, going by its types, which are all a page can see until the drop.
 * Dragging text or a link does not, so it drops into the message as usual.
 * @param {ArrayLike<string>} types
 */
export function carriesFiles(types) {
  return Array.from(types).includes("Files");
}

/**
 * Stops files dropped anywhere on `target` (the window) from opening in the dashboard's tab,
 * which would close it along with any unsent message. Only drags that carry files are stopped,
 * so text or a link still drops into a text field. A drop the composer already took is left
 * alone; any other file drop calls `onMiss`.
 * @param {EventTarget} target
 * @param {() => void} onMiss
 */
export function guardFileDrops(target, onMiss) {
  /** @param {Event & { dataTransfer?: { types: ArrayLike<string> } | null }} event */
  const guard = (event) => {
    if (event.defaultPrevented || !carriesFiles(event.dataTransfer?.types ?? [])) return;
    event.preventDefault();
    if (event.type === "drop") onMiss();
  };
  target.addEventListener("dragover", guard);
  target.addEventListener("drop", guard);
}

/** The most the server takes in one request, the same as `MAX_BODY_BYTES` in src/server.ts. */
export const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

/** What fits, said in the size of the files themselves: base64 makes them a third larger. */
export const SIZE_NOTE = "A prompt and its files can be about 24 MB in all.";

/**
 * Whether files are too large to go in one prompt, going by their sizes, so none has to be read
 * first. `attached` are those already attached.
 * @param {{ data: string }[]} attached
 * @param {{ size: number }[]} files
 */
export function filesTooLarge(attached, files) {
  let size = 0;
  for (const { data } of attached) size += data.length;
  for (const file of files) size += Math.ceil(file.size / 3) * 4;
  return size > MAX_REQUEST_BYTES;
}

/**
 * Whether a prompt with its files is more than the server takes in one request.
 * @param {{ text: string, attachments: { name: string, mime: string, data: string }[], hints?: object }} message
 */
export function messageTooLarge(message) {
  // Base64 goes into JSON as it is, a byte a character, so only the rest has to be written out.
  const attachments = message.attachments.map((file) => ({ ...file, data: "" }));
  let size = new TextEncoder().encode(JSON.stringify({ ...message, attachments })).length;
  for (const { data } of message.attachments) size += data.length;
  return size > MAX_REQUEST_BYTES;
}

/** Image types every current browser can draw, so their thumbnails never show as broken. */
const DRAWABLE = new Set([
  "image/apng",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/svg+xml",
  "image/webp",
]);

/**
 * A thumbnail for an attachment, as a data: URL of its own bytes, or null for one that is not an
 * image a browser can draw. An SVG drawn by an <img> runs no scripts.
 * @param {{ name: string, mime: string, data: string }} attachment
 * @returns {string | null}
 */
export function thumbnailSource(attachment) {
  if (!DRAWABLE.has(attachment.mime) || !attachment.data) return null;
  return `data:${attachment.mime};base64,${attachment.data}`;
}
