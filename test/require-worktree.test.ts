import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { blockReason, gitCommitDir } from "../.claude/hooks/require-worktree.ts";

const HOOK = path.resolve(import.meta.dirname, "../.claude/hooks/require-worktree.ts");

let root: string;
let main: string;
let worktree: string;
let other: string;
let plain: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore", windowsHide: true });
}

function makeRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(dir, "README.md"), "hello\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "Initial commit");
}

before(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "require-worktree-")));
  main = path.join(root, "repo");
  worktree = path.join(main, ".claude", "worktrees", "feature");
  other = path.join(root, "other");
  plain = path.join(root, "plain");
  makeRepo(main);
  git(main, "worktree", "add", "-q", "-b", "feature", worktree);
  makeRepo(other);
  mkdirSync(plain);
});

after(() => rmSync(root, { recursive: true, force: true }));

const write = (cwd: string, file_path: string) => ({
  cwd,
  tool_name: "Write",
  tool_input: { file_path, content: "x" },
});
const bash = (cwd: string, command: string) => ({
  cwd,
  tool_name: "Bash",
  tool_input: { command },
});

test("file edits in the main checkout are blocked", () => {
  const reason = blockReason(write(main, path.join(main, "README.md")));
  assert.match(reason ?? "", /main checkout/);
  assert.match(reason ?? "", /EnterWorktree/);
  assert.ok(blockReason({ ...write(main, "src/new.ts"), tool_name: "Edit" }));
  assert.ok(
    blockReason({
      cwd: main,
      tool_name: "NotebookEdit",
      tool_input: { notebook_path: path.join(main, "a.ipynb") },
    }),
  );
});

test("new files in folders that don't exist yet are still checked", () => {
  assert.ok(blockReason(write(main, path.join(main, "deep", "new", "file.ts"))));
  assert.equal(
    blockReason(write(worktree, path.join(worktree, "deep", "new", "file.ts"))),
    undefined,
  );
});

test("file edits inside a linked worktree are allowed", () => {
  assert.equal(blockReason(write(worktree, path.join(worktree, "README.md"))), undefined);
  assert.equal(blockReason(write(worktree, "src/new.ts")), undefined);
});

test("a worktree session can't reach back into the main checkout", () => {
  assert.ok(blockReason(write(worktree, path.join(main, "README.md"))));
});

test("files outside this repo are left alone", () => {
  assert.equal(blockReason(write(main, path.join(other, "README.md"))), undefined);
  assert.equal(blockReason(write(main, path.join(plain, "notes.md"))), undefined);
  assert.equal(blockReason(write(plain, path.join(plain, "notes.md"))), undefined);
});

test("git commit in the main checkout is blocked, other commands are not", () => {
  assert.match(blockReason(bash(main, 'git commit -m "Add thing"')) ?? "", /main checkout/);
  assert.ok(blockReason(bash(main, "npm test && git add . && git commit -m x")));
  assert.equal(blockReason(bash(main, "git status")), undefined);
  assert.equal(blockReason(bash(main, "git log --grep commit")), undefined);
  assert.equal(blockReason(bash(main, "npm test")), undefined);
  assert.equal(blockReason(bash(worktree, "git commit -m x")), undefined);
  assert.ok(blockReason(bash(worktree, `git -C "${main}" commit -m x`)));
});

test("other tools and malformed input are allowed", () => {
  assert.equal(
    blockReason({ cwd: main, tool_name: "Read", tool_input: { file_path: "a" } }),
    undefined,
  );
  assert.equal(blockReason({ cwd: main, tool_name: "Write", tool_input: {} }), undefined);
  assert.equal(blockReason({ tool_name: "Write", tool_input: { file_path: "a" } }), undefined);
  assert.equal(blockReason({}), undefined);
});

test("gitCommitDir finds the commit subcommand past git's global options", () => {
  const cwd = path.resolve("/work");
  assert.equal(gitCommitDir("git commit -m x", cwd), cwd);
  assert.equal(gitCommitDir("git -c core.editor=true commit", cwd), cwd);
  assert.equal(gitCommitDir("git -C sub commit --amend", cwd), path.resolve(cwd, "sub"));
  assert.equal(gitCommitDir("git --no-pager -C=x log; echo done", cwd), undefined);
  assert.equal(gitCommitDir("/usr/bin/git commit", cwd), cwd);
  assert.equal(gitCommitDir("git.exe commit", cwd), cwd);
  assert.equal(gitCommitDir("git log --grep commit", cwd), undefined);
  assert.equal(gitCommitDir("echo git commit", cwd), undefined);
  assert.equal(gitCommitDir("npm test", cwd), undefined);
});

function runHook(input: string) {
  return spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", windowsHide: true });
}

test("the hook exits 2 with the reason on stderr when it blocks", () => {
  const result = runHook(JSON.stringify(write(main, path.join(main, "README.md"))));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /main checkout/);
});

test("the hook exits 0 when it allows, including on bad input", () => {
  assert.equal(runHook(JSON.stringify(write(worktree, path.join(worktree, "a.ts")))).status, 0);
  assert.equal(runHook("not json").status, 0);
  assert.equal(runHook("").status, 0);
});
