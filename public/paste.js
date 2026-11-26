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
