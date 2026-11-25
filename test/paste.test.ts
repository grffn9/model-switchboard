import assert from "node:assert/strict";
import { test } from "node:test";
import { pastedImages } from "../public/paste.js";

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
