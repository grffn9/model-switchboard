/** Turning a paste into attachments, kept free of the DOM so it can be tested in Node. */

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
