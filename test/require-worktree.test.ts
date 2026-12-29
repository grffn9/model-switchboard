import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { blockReason, gitCommitDirs, HOOKED_TOOLS } from "../.claude/hooks/require-worktree.ts";

const HOOK = path.resolve(import.meta.dirname, "../.claude/hooks/require-worktree.ts");
const SETTINGS = path.resolve(import.meta.dirname, "../.claude/settings.json");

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
const powershell = (cwd: string, command: string) => ({
  ...bash(cwd, command),
  tool_name: "PowerShell",
});
/** How Git Bash writes a Windows path (`/c/dev`). Paths without a drive only get `/` separators. */
const bashPath = (p: string) =>
  p.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);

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

test("git commit in the main checkout is blocked from PowerShell", () => {
  assert.match(blockReason(powershell(main, "git commit -m x")) ?? "", /main checkout/);
  assert.ok(blockReason(powershell(main, "git add .; if ($?) { git commit -m x }")));
  assert.ok(blockReason(powershell(main, "echo @'\nDon't stop\n'@; git commit -m 'x'")));
  assert.equal(blockReason(powershell(main, "git status")), undefined);
  assert.equal(blockReason(powershell(worktree, "git commit -m x")), undefined);
});

test("a folder change before the commit is followed", () => {
  assert.ok(blockReason(bash(worktree, `cd "${bashPath(main)}" && git commit -m x`)));
  assert.ok(blockReason(bash(worktree, `git -C "${bashPath(main)}" commit -m x`)));
  assert.ok(blockReason(bash(worktree, "cd ../../..\ngit commit -m x")));
  assert.ok(blockReason(powershell(worktree, `cd "${main}"; git commit -m x`)));
  assert.ok(blockReason(powershell(worktree, `Set-Location -Path '${main}'; git commit -m x`)));
  assert.equal(blockReason(bash(main, `cd "${bashPath(worktree)}" && git commit -m x`)), undefined);
  assert.equal(blockReason(powershell(main, `sl "${worktree}"; git commit -m x`)), undefined);
});

test("every commit in a command is checked", () => {
  const command = `git commit -m x && cd "${bashPath(main)}" && git commit -m y`;
  assert.ok(blockReason(bash(worktree, command)));
});

test("leading NAME=value words don't hide the commit", () => {
  assert.ok(blockReason(bash(main, "GIT_EDITOR=true git commit")));
  assert.ok(blockReason(bash(main, 'A=1 B="two words" git commit -m x')));
  assert.equal(blockReason(bash(worktree, "GIT_EDITOR=true git commit")), undefined);
});

test("a folder the hook can't work out is allowed", () => {
  assert.equal(blockReason(bash(main, "cd $DIR && git commit -m x")), undefined);
  assert.equal(blockReason(bash(main, 'cd "$DIR/sub" && git commit -m x')), undefined);
  assert.equal(blockReason(bash(main, "cd - && git commit -m x")), undefined);
  assert.equal(blockReason(powershell(main, "cd $dir; git commit -m x")), undefined);
  assert.ok(blockReason(bash(worktree, `cd $DIR; cd "${bashPath(main)}"; git commit -m x`)));
});

test("the settings matcher lists every tool the hook handles", () => {
  const settings = JSON.parse(readFileSync(SETTINGS, "utf8")) as {
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  const entry = settings.hooks.PreToolUse.find((e) =>
    e.hooks.some((h) => h.command.includes("require-worktree.ts")),
  );
  assert.deepEqual(entry?.matcher.split("|").sort(), [...HOOKED_TOOLS].sort());
});

test("gitCommitDirs finds the commit subcommand past git's global options", () => {
  const cwd = path.resolve("/work");
  assert.deepEqual(gitCommitDirs("git commit -m x", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("git -c core.editor=true commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("git -C sub commit --amend", cwd), [path.resolve(cwd, "sub")]);
  assert.deepEqual(gitCommitDirs("git --no-pager -C=x log; echo done", cwd), []);
  assert.deepEqual(gitCommitDirs("/usr/bin/git commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("git.exe commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("git log --grep commit", cwd), []);
  assert.deepEqual(gitCommitDirs("echo git commit", cwd), []);
  assert.deepEqual(gitCommitDirs("npm test", cwd), []);
});

test("a cd in a subshell ends with it", () => {
  const cwd = path.resolve("/work");
  const sub = path.resolve(cwd, "sub");
  assert.deepEqual(gitCommitDirs("(cd sub && npm test); git commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("(cd sub && git commit)", cwd), [sub]);
  assert.deepEqual(gitCommitDirs('out="$(cd sub && git commit -m "x")"; git commit', cwd), [
    sub,
    cwd,
  ]);
  assert.deepEqual(gitCommitDirs("(cd sub); git commit", cwd, "PowerShell"), [sub]);
});

test("pushd and popd are followed", () => {
  const cwd = path.resolve("/work");
  const sub = path.resolve(cwd, "sub");
  assert.deepEqual(gitCommitDirs("pushd sub && git commit; popd; git commit", cwd), [sub, cwd]);
  assert.deepEqual(gitCommitDirs("pushd sub; pushd; git commit; pushd; git commit", cwd), [
    cwd,
    sub,
  ]);
  assert.deepEqual(gitCommitDirs("pushd $DIR; git commit; popd; git commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("popd; git commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("pushd sub; (popd; git commit); popd; git commit", cwd), [
    cwd,
    cwd,
  ]);
  assert.deepEqual(
    gitCommitDirs(
      "Push-Location -Path sub; git commit; Pop-Location; git commit",
      cwd,
      "PowerShell",
    ),
    [sub, cwd],
  );
  assert.deepEqual(gitCommitDirs("pushd; cd sub; popd; git commit", cwd, "PowerShell"), [cwd]);
});

test("a commit after env is checked", () => {
  const cwd = path.resolve("/work");
  const sub = path.resolve(cwd, "sub");
  assert.deepEqual(gitCommitDirs("env A=1 B='two words' git commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("/usr/bin/env -i -u HOME A=1 git commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("env -C sub git commit; git commit", cwd), [sub, cwd]);
  assert.deepEqual(gitCommitDirs("env --chdir=sub git commit", cwd), [sub]);
  assert.deepEqual(gitCommitDirs("env -C $DIR git commit", cwd), []);
  assert.deepEqual(gitCommitDirs("env A=1 echo git commit", cwd), []);
});

test("time, command and sudo don't hide a commit in the main checkout", () => {
  for (const command of [
    "time git commit -m x",
    "time -p git commit -m x",
    "command git commit -m x",
    "command -p git commit -m x",
    "sudo git commit -m x",
    "sudo -u name git commit -m x",
  ]) {
    assert.match(blockReason(bash(main, command)) ?? "", /main checkout/, command);
    assert.equal(blockReason(bash(worktree, command)), undefined, command);
  }
  assert.ok(blockReason(powershell(main, "sudo git commit -m x")));
  assert.equal(blockReason(powershell(worktree, "sudo git commit -m x")), undefined);
});

test("a commit after time, command or sudo with options is checked", () => {
  const cwd = path.resolve("/work");
  const sub = path.resolve(cwd, "sub");
  for (const command of [
    "time -- git commit",
    "/usr/bin/time -v -o out.txt --format=%e git commit",
    "time { git commit; }",
    "time ! git commit",
    "if time git commit; then echo ok; fi",
    "command -- git commit",
    "sudo -uname git commit",
    "sudo -nu name -g staff git commit",
    "sudo --user=name --group staff git commit",
    "sudo -E -- git commit",
    "sudo A=1 git commit",
    "time sudo -u name env B=2 command -p git commit",
    "sudo bash -c 'git commit'",
  ]) {
    assert.deepEqual(gitCommitDirs(command, cwd), [cwd], command);
  }
  assert.deepEqual(gitCommitDirs("sudo -D sub git commit; git commit", cwd), [sub, cwd]);
  assert.deepEqual(gitCommitDirs("sudo --chdir=sub git commit", cwd), [sub]);
  assert.deepEqual(gitCommitDirs("sudo -D $DIR git commit", cwd), []);
  // A login shell starts in the user's home folder, and a chroot has its own folders.
  assert.deepEqual(gitCommitDirs("sudo -iu name git commit", cwd), []);
  assert.deepEqual(gitCommitDirs("sudo -R jail git commit", cwd), []);
});

test("a cd after time or command moves the shell, but not after sudo", () => {
  const cwd = path.resolve("/work");
  const sub = path.resolve(cwd, "sub");
  assert.deepEqual(gitCommitDirs("time cd sub; git commit", cwd), [sub]);
  assert.deepEqual(gitCommitDirs("command cd sub && git commit", cwd), [sub]);
  assert.deepEqual(gitCommitDirs("command pushd sub; popd; git commit", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("sudo cd sub; git commit", cwd), [cwd]);
});

test("commands that only mention time, command, sudo or git commit are allowed", () => {
  for (const command of [
    "command -v git",
    "command -v git commit",
    "command -pV git commit",
    "command",
    "time",
    "time git status",
    "sudo -u git commit",
    "sudo -l git commit",
    "sudo --edit git commit",
    "echo sudo git commit",
    "time echo git commit",
    "git log --grep 'sudo git commit'",
  ]) {
    assert.equal(blockReason(bash(main, command)), undefined, command);
  }
});

test("a commit after a Bash keyword or brace is checked", () => {
  const cwd = path.resolve("/work");
  const sub = path.resolve(cwd, "sub");
  for (const command of [
    "if git commit; then echo ok; fi",
    "if npm test; then git commit; fi",
    "if npm test; then echo ok; else A=1 git commit; fi",
    "for x in 1 2; do git commit; done",
    "if ! git commit; then echo no; fi",
    "{ git commit; }",
  ]) {
    assert.deepEqual(gitCommitDirs(command, cwd), [cwd], command);
  }
  assert.deepEqual(gitCommitDirs("{ cd sub; git commit; }", cwd), [sub]);
  assert.deepEqual(gitCommitDirs("echo if then { git commit", cwd), []);
});

test("a commit in a literal bash -c or sh -c script is checked", () => {
  const cwd = path.resolve("/work");
  const sub = path.resolve(cwd, "sub");
  assert.deepEqual(gitCommitDirs('bash -c "git commit -m \\"x\\""', cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("sh -c 'cd sub && git commit'; git commit", cwd), [sub, cwd]);
  assert.deepEqual(gitCommitDirs("env A=1 bash -euo pipefail -c 'git commit'", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("/bin/bash --login -c 'git commit'", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("bash -c 'if true; then git commit; fi'", cwd, "PowerShell"), [
    cwd,
  ]);
  assert.deepEqual(gitCommitDirs("bash -c \"echo 'git commit'\"", cwd), []);
  assert.deepEqual(gitCommitDirs("bash run.sh -c 'git commit'", cwd), []);
  assert.deepEqual(gitCommitDirs('bash -c "$SCRIPT; git commit"', cwd), []);
  assert.deepEqual(gitCommitDirs("echo bash -c 'git commit'", cwd), []);
});

test("quoted text, comments and heredocs are not read as commands", () => {
  const cwd = path.resolve("/work");
  const heredoc = "cat > msg <<'EOF'\ndon't\ncd sub\nEOF\ngit commit -m 'x'";
  assert.deepEqual(gitCommitDirs('echo "then; cd sub" && git commit', cwd), [cwd]);
  assert.deepEqual(gitCommitDirs('git commit -m "one\n\ncd sub && git commit"', cwd), [cwd]);
  assert.deepEqual(gitCommitDirs("# don't cd sub\ngit commit -m 'x'", cwd), [cwd]);
  assert.deepEqual(gitCommitDirs(heredoc, cwd), [cwd]);
  assert.deepEqual(gitCommitDirs('cd "a (b) & c" && git commit', cwd), [
    path.resolve(cwd, "a (b) & c"),
  ]);
  assert.deepEqual(gitCommitDirs("cd my\\ dir && git \\\n commit", cwd), [
    path.resolve(cwd, "my dir"),
  ]);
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
