import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { mainCheckoutRoot } from "../src/checkout.ts";

// realpath, so a short (8.3) temp path on Windows matches the long one git prints.
const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "switchboard-checkout-")));
after(() => rmSync(base, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    stdio: "ignore",
  });
}

const main = path.join(base, "repo");
const worktree = path.join(main, ".claude", "worktrees", "feature");
mkdirSync(main);
git(main, "init", "--quiet");
git(main, "commit", "--quiet", "--allow-empty", "-m", "first");
git(main, "worktree", "add", "--quiet", "-b", "feature", worktree);

test("in the main checkout, the main checkout is the repo itself", () => {
  assert.equal(mainCheckoutRoot(main), main);
});

test("in a git worktree, the main checkout is the repo the worktree belongs to", () => {
  assert.equal(mainCheckoutRoot(worktree), main);
});

test("outside a git repo, the folder is its own checkout", () => {
  const plain = path.join(base, "plain");
  mkdirSync(plain);
  // The ceiling stops git from finding a repo above the temp folder.
  assert.equal(
    mainCheckoutRoot(plain, undefined, { ...process.env, GIT_CEILING_DIRECTORIES: base }),
    plain,
  );
});

test("without git installed, the folder is its own checkout", () => {
  const missing = () => {
    throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
  };
  assert.equal(mainCheckoutRoot(worktree, missing), worktree);
});

test("a git dir that is not a .git folder, as in a bare repo, falls back to the folder", () => {
  const bare = () => `${path.join(base, "bare.git")}\n`;
  assert.equal(mainCheckoutRoot(worktree, bare), worktree);
});
