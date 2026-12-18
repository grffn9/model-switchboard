import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const LOCKFILE = path.resolve(import.meta.dirname, "../package-lock.json");
const MANIFEST = path.resolve(import.meta.dirname, "../package.json");

interface LockedPackage {
  version?: string;
}

function lockedVersions(name: string): Map<string, string> {
  const lock = JSON.parse(readFileSync(LOCKFILE, "utf8")) as {
    packages: Record<string, LockedPackage>;
  };
  const found = new Map<string, string>();
  for (const [where, pkg] of Object.entries(lock.packages)) {
    if (where === `node_modules/${name}` || where.endsWith(`/node_modules/${name}`)) {
      found.set(where, pkg.version ?? "");
    }
  }
  return found;
}

function atLeast(version: string, minimum: string): boolean {
  const have = version.split(".").map(Number);
  const want = minimum.split(".").map(Number);
  for (const [i, part] of want.entries()) {
    const mine = have[i] ?? 0;
    if (mine !== part) return mine > part;
  }
  return true;
}

// GHSA-ghv9-86vm-4v8m: cross-spawn before 7.1.0 lets arguments inject commands when it spawns
// a batch file on Windows, and npm-installed CLIs there are .cmd shims that get prompt text.
test("every locked copy of cross-spawn is past the Windows command injection advisory", () => {
  const copies = lockedVersions("cross-spawn");
  assert.ok(copies.size > 0, "cross-spawn is in the lockfile");
  for (const [where, version] of copies) {
    assert.ok(
      atLeast(version, "7.1.2"),
      `${where} is cross-spawn ${version}, needs 7.1.2 or later`,
    );
  }
});

// A commit pin hides which release this is, and makes Renovate open a PR for every merge there.
test("model-backends is pinned to a release tag, and the lockfile has that release", () => {
  const { dependencies } = JSON.parse(readFileSync(MANIFEST, "utf8")) as {
    dependencies: Record<string, string>;
  };
  const pin = dependencies["model-backends"] ?? "";
  const release = /^github:grffn9\/model-backends#v(\d+\.\d+\.\d+)$/.exec(pin)?.[1];
  assert.ok(release, `pin a model-backends release tag (#vX.Y.Z), not ${pin}`);
  assert.deepEqual([...lockedVersions("model-backends").values()], [release]);
});
