import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { folderName, listFolders } from "../src/folders.ts";

const root = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("lists the folders inside each root, by name, skipping hidden folders and files", () => {
  for (const name of ["zeta", "Alpha", ".git", "node_modules"]) mkdirSync(path.join(root, name));
  writeFileSync(path.join(root, "notes.txt"), "x");
  const other = path.join(root, "zeta");
  mkdirSync(path.join(other, "inner"));

  const folders = listFolders([root, path.join(root, "missing"), other, root]);
  assert.deepEqual(
    folders.map((folder) => folder.path),
    [path.join(root, "Alpha"), path.join(root, "zeta"), path.join(other, "inner")],
  );
  assert.deepEqual(
    folders.map((folder) => folder.name),
    ["Alpha", "zeta", "inner"],
  );
});

test("a folder is named after its last part", () => {
  assert.equal(folderName(path.join(root, "model-switchboard")), "model-switchboard");
  assert.equal(folderName(path.parse(root).root), path.parse(root).root);
});
