import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { findMainCheckoutRoot, mainCheckoutRoot } from "../src/checkout.ts";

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

test("git that answers with an error, as outside a repo, means the folder is its own checkout", () => {
  const notARepo = () => {
    throw Object.assign(new Error("Command failed: git rev-parse"), { status: 128, signal: null });
  };
  assert.equal(mainCheckoutRoot(worktree, notARepo), worktree);
});

test("git that doesn't answer in time is an error, not a sign there is no repo", () => {
  // The shape execFileSync throws when its timeout ends the call.
  const slow = () => {
    throw Object.assign(new Error("spawnSync git ETIMEDOUT"), {
      code: "ETIMEDOUT",
      signal: "SIGTERM",
      status: null,
    });
  };
  assert.throws(
    () => mainCheckoutRoot(worktree, slow),
    (error: Error) => error.message.includes(worktree) && /in time/.test(error.message),
  );
});

test("git that is stopped before it answers is an error, not a sign there is no repo", () => {
  const killed = () => {
    throw Object.assign(new Error("Command failed: git rev-parse"), {
      signal: "SIGKILL",
      status: null,
    });
  };
  assert.throws(
    () => mainCheckoutRoot(worktree, killed),
    (error: Error) => error.message.includes(worktree),
  );
});

test("the lookup that doesn't block finds the same main checkout", async () => {
  assert.equal(await findMainCheckoutRoot(main), main);
  assert.equal(await findMainCheckoutRoot(worktree), main);
  const plain = path.join(base, "plain-async");
  mkdirSync(plain);
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: base };
  assert.equal(await findMainCheckoutRoot(plain, undefined, env), plain);
});

test("other work goes on while git is asked for the main checkout", async () => {
  let ranMeanwhile = false;
  setImmediate(() => {
    ranMeanwhile = true;
  });
  // A lookup that held the event loop would finish before the callback above had its turn.
  assert.equal(await findMainCheckoutRoot(worktree), main);
  assert.equal(ranMeanwhile, true);
});

test("the lookup that doesn't block reads git's answers as the blocking one does", async () => {
  const fails = (error: object) => () => Promise.reject(Object.assign(new Error("git"), error));
  assert.equal(await findMainCheckoutRoot(worktree, fails({ code: "ENOENT" })), worktree);
  assert.equal(await findMainCheckoutRoot(worktree, fails({ status: 128 })), worktree);
  assert.equal(
    await findMainCheckoutRoot(worktree, () => Promise.resolve(path.join(base, "bare.git"))),
    worktree,
  );
  await assert.rejects(
    findMainCheckoutRoot(worktree, fails({ code: "ETIMEDOUT", status: null })),
    (error: Error) => error.message.includes(worktree) && /in time/.test(error.message),
  );
  await assert.rejects(
    findMainCheckoutRoot(worktree, fails({ signal: "SIGKILL", status: null })),
    (error: Error) => error.message.includes(worktree) && /failed/.test(error.message),
  );
});
