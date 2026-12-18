import { execFileSync, execSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { archiveName, ARCHIVE_FOLDER } from "../src/installed/update.ts";
import { nodeName } from "../src/installed/supervisor.ts";

/**
 * Builds the archive an installed copy runs from, for the system this runs on: the app, its
 * dependencies without the development ones, and the Node this runs with. The installers unpack
 * it, and updates download it. Writes it to dist/, and the same files to dist/model-switchboard/.
 *
 *   node installer/archive.ts
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const STAGE = path.join(DIST, ARCHIVE_FOLDER);

rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
for (const item of [
  "src",
  "public",
  "config",
  "package.json",
  "package-lock.json",
  ".npmrc",
  ".env.example",
  "LICENSE",
]) {
  cpSync(path.join(ROOT, item), path.join(STAGE, item), { recursive: true });
}
// Through the shell, since npm is a .cmd file on Windows.
execSync("npm ci --omit=dev --no-audit --no-fund", { cwd: STAGE, stdio: "inherit" });
// Links to commands nothing here runs.
rmSync(path.join(STAGE, "node_modules", ".bin"), { recursive: true, force: true });

if (process.platform === "darwin") {
  // For both chips, since either one's archive goes into the same installer.
  const arches = ["-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=13.5"];
  const source = path.join(ROOT, "installer", "macos", "open.c");
  const out = path.join(STAGE, "open-app");
  execFileSync("clang", [...arches, "-Os", "-Wall", "-Werror", "-o", out, source], {
    stdio: "inherit",
  });
}

const node = path.join(STAGE, nodeName());
copyFileSync(process.execPath, node);
chmodSync(node, 0o755);
// Node's license has to go wherever Node does. It sits beside node.exe, or above bin/node.
const bin = path.dirname(process.execPath);
const license = [bin, path.dirname(bin)]
  .map((folder) => path.join(folder, "LICENSE"))
  .find((file) => existsSync(file));
if (license) copyFileSync(license, path.join(STAGE, "LICENSE-node"));
else if (process.env.CI) throw new Error(`No license found beside ${process.execPath}`);
else console.warn(`No license found beside ${process.execPath}: don't publish this archive.`);

if (process.platform !== "win32") {
  writeFileSync(
    path.join(STAGE, "install"),
    `#!/bin/sh
# Installs Model Switchboard for you. Needs no root.
here=$(cd "$(dirname "$0")" && pwd)
exec "$here/node" "$here/src/installed/install.ts" install "$@"
`,
    { mode: 0o755 },
  );
}

// From inside dist/, so no path has a drive letter: some tars read C: as a remote host.
execFileSync("tar", ["-czf", archiveName(), ARCHIVE_FOLDER], { cwd: DIST, stdio: "inherit" });
console.log(`Built ${path.join("dist", archiveName())}`);
