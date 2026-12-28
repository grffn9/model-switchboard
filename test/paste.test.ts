import assert from "node:assert/strict";
import { test } from "node:test";
import {
  carriesFiles,
  droppedFiles,
  filesTooLarge,
  guardFileDrops,
  MAX_REQUEST_BYTES,
  messageTooLarge,
  pastedImages,
  thumbnailSource,
} from "../public/paste.js";

/** A stand-in for the paste event's DataTransfer: its files and its plain text. */
function clipboard(files: File[], text = "") {
  return { files, getData: (type: string) => (type === "text/plain" ? text : "") };
}

function screenshot(name = "image.png", type = "image/png") {
  return new File(["png bytes"], name, { type });
}

test("a pasted screenshot becomes an image attachment, with its bytes", async () => {
  const [image, ...rest] = pastedImages(clipboard([screenshot()]), []);
  assert.ok(image);
  assert.equal(rest.length, 0);
  assert.equal(image.type, "image/png");
  assert.equal(image.name, "Pasted image.png");
  assert.equal(await image.text(), "png bytes");
});

test("pasting text attaches nothing, even when the clipboard also holds an image", () => {
  // Office and Excel put a picture of the copied cells on the clipboard beside the text.
  assert.deepEqual(pastedImages(clipboard([screenshot()], "Q3\t1200"), []), []);
  assert.deepEqual(pastedImages(clipboard([], "just text"), []), []);
});

test("pasted files that are not images are left out", () => {
  const notes = new File(["notes"], "notes.txt", { type: "text/plain" });
  const pasted = pastedImages(clipboard([notes, screenshot()]), []);
  assert.deepEqual(
    pasted.map((file) => file.type),
    ["image/png"],
  );
});

test("pasted images get names distinct from each other and from what is already attached", () => {
  const pasted = pastedImages(
    clipboard([screenshot(), screenshot("", "image/jpeg"), screenshot("image.png")]),
    ["Pasted image.png", "report.pdf"],
  );
  assert.deepEqual(
    pasted.map((file) => file.name),
    ["Pasted image 2.png", "Pasted image.jpg", "Pasted image 3.png"],
  );
});

test("a copied image file keeps its own name", () => {
  const pasted = pastedImages(clipboard([screenshot("checkout-bug.png")]), []);
  assert.deepEqual(
    pasted.map((file) => file.name),
    ["checkout-bug.png"],
  );
});

/** A stand-in for the drop event's DataTransfer: its files, and an item for each saying if it is a folder. */
function drop(files: File[], folders: string[] = []) {
  return {
    files,
    items: files.map((file) => ({
      kind: "file",
      webkitGetAsEntry: () => ({ isDirectory: folders.includes(file.name) }),
    })),
  };
}

test("dropped files attach as they are, with their names and bytes", async () => {
  const notes = new File(["notes"], "notes.txt", { type: "text/plain" });
  const dropped = droppedFiles(drop([notes, screenshot("checkout-bug.png")]));
  assert.deepEqual(
    dropped.map((file) => file.name),
    ["notes.txt", "checkout-bug.png"],
  );
  assert.equal(await dropped[0]?.text(), "notes");
});

test("dropping text or a link attaches nothing", () => {
  assert.deepEqual(droppedFiles({ files: [], items: [{ kind: "string" }] }), []);
});

test("a dropped folder is left out, since it cannot be read as a file", () => {
  const folder = new File([], "screenshots", { type: "" });
  const dropped = droppedFiles(drop([folder, screenshot("a.png")], ["screenshots"]));
  assert.deepEqual(
    dropped.map((file) => file.name),
    ["a.png"],
  );
});

test("dropped files are kept when the browser cannot tell files from folders", () => {
  const dropped = droppedFiles({ files: [screenshot("a.png")] });
  assert.deepEqual(
    dropped.map((file) => file.name),
    ["a.png"],
  );
});

test("only a drag that carries files shows the drop state", () => {
  assert.equal(carriesFiles(["Files"]), true);
  assert.equal(carriesFiles(["text/uri-list", "Files"]), true);
  assert.equal(carriesFiles(["text/plain", "text/html"]), false);
  assert.equal(carriesFiles([]), false);
});

/** A cancelable drag event carrying `types`, as the browser fires it on the window. */
function drag(type: "dragover" | "drop", types: string[]) {
  return Object.assign(new Event(type, { cancelable: true }), { dataTransfer: { types } });
}

test("a file dropped outside the composer is stopped, so the browser does not open it", () => {
  const page = new EventTarget();
  let misses = 0;
  guardFileDrops(page, () => misses++);
  const over = drag("dragover", ["Files"]);
  const dropped = drag("drop", ["Files"]);
  page.dispatchEvent(over);
  page.dispatchEvent(dropped);
  assert.equal(over.defaultPrevented, true);
  assert.equal(dropped.defaultPrevented, true);
  assert.equal(misses, 1);
});

test("dragged text or a link is left to the browser, so it still drops into a text field", () => {
  const page = new EventTarget();
  let misses = 0;
  guardFileDrops(page, () => misses++);
  const over = drag("dragover", ["text/plain", "text/uri-list"]);
  const dropped = drag("drop", ["text/plain", "text/uri-list"]);
  page.dispatchEvent(over);
  page.dispatchEvent(dropped);
  assert.equal(over.defaultPrevented, false);
  assert.equal(dropped.defaultPrevented, false);
  assert.equal(misses, 0);
});

test("a drop the composer already handled is not reported as a miss", () => {
  const page = new EventTarget();
  let misses = 0;
  guardFileDrops(page, () => misses++);
  const dropped = drag("drop", ["Files"]);
  dropped.preventDefault();
  page.dispatchEvent(dropped);
  assert.equal(misses, 0);
});

test("an image attachment's thumbnail is its own data as a data URL", () => {
  assert.equal(
    thumbnailSource({ name: "a.png", mime: "image/png", data: "iVBORw0K" }),
    "data:image/png;base64,iVBORw0K",
  );
  assert.equal(
    thumbnailSource({ name: "b.jpg", mime: "image/jpeg", data: "/9j/" }),
    "data:image/jpeg;base64,/9j/",
  );
});

test("attachments a browser cannot draw as an image get no thumbnail", () => {
  assert.equal(thumbnailSource({ name: "notes.txt", mime: "text/plain", data: "bm90ZXM=" }), null);
  assert.equal(thumbnailSource({ name: "scan.tiff", mime: "image/tiff", data: "SUkq" }), null);
  assert.equal(thumbnailSource({ name: "photo.heic", mime: "image/heic", data: "AAAA" }), null);
  assert.equal(thumbnailSource({ name: "empty.png", mime: "image/png", data: "" }), null);
});

test("files are too large by what they come to as base64, counting those already attached", () => {
  // The largest file whose base64 fits, as every 3 bytes become 4 characters.
  const most = (MAX_REQUEST_BYTES / 4) * 3;
  assert.equal(filesTooLarge([], []), false);
  assert.equal(filesTooLarge([], [{ size: most }]), false);
  assert.equal(filesTooLarge([], [{ size: most + 1 }]), true);
  assert.equal(filesTooLarge([], [{ size: most / 2 }, { size: most / 2 }]), false);
  assert.equal(filesTooLarge([], [{ size: most / 2 }, { size: most / 2 + 1 }]), true);
  assert.equal(filesTooLarge([{ data: "AAAA" }], [{ size: most - 3 }]), false);
  assert.equal(filesTooLarge([{ data: "AAAA" }], [{ size: most - 2 }]), true);
});

test("a message is too large by the bytes of the JSON it is sent as", () => {
  const message = (text: string, room = 0) => {
    const file = { name: "naïve.png", mime: "image/png", data: "" };
    const rest = { text, attachments: [file, { ...file }], hints: { effort: "auto" } };
    const used = Buffer.byteLength(JSON.stringify(rest));
    const [first, second] = rest.attachments;
    assert.ok(first && second);
    first.data = "A".repeat(1000);
    second.data = "A".repeat(MAX_REQUEST_BYTES - used - 1000 - room);
    return rest;
  };
  for (const text of ["What changed?", 'Quotes " and\nlines, and é']) {
    const full = message(text);
    assert.equal(Buffer.byteLength(JSON.stringify(full)), MAX_REQUEST_BYTES);
    assert.equal(messageTooLarge(full), false);
    assert.equal(messageTooLarge(message(text, -1)), true);
  }
});
