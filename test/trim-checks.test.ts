import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { APP_FILE, hookReply, trimChecks, unattendedSettings } from "../src/trim-checks.ts";

const ROOT = mkdtempSync(path.join(os.tmpdir(), "trim checks "));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const CHECKS = [
  "npm ci",
  "npm test",
  'npx prettier --check "src/**/*.ts"',
  "cd web && npm run lint",
];
const CUT = "2>&1 | tail -n 100";

test("a configured check keeps only the end of its output", () => {
  assert.equal(trimChecks("npm test", CHECKS), `set -o pipefail; npm test ${CUT}`);
  assert.equal(
    trimChecks('npx prettier --check "src/**/*.ts"', CHECKS),
    `set -o pipefail; npx prettier --check "src/**/*.ts" ${CUT}`,
  );
});

test("a folder change before a check, and checks in a chain, are handled", () => {
  const cases = [
    ["cd web && npm test", `cd web && npm test ${CUT}`],
    ['cd "C:\\my repo" && npm test', `cd "C:\\my repo" && npm test ${CUT}`],
    ["cd '/my repo'; npm ci&&npm test", `cd '/my repo'; npm ci ${CUT}&&npm test ${CUT}`],
    ["npm ci ; npm test", `npm ci ${CUT} ; npm test ${CUT}`],
    // A check that is a chain itself.
    ["cd web && npm run lint", `cd web && npm run lint ${CUT}`],
  ];
  for (const [command = "", trimmed] of cases) {
    assert.equal(trimChecks(command, CHECKS), `set -o pipefail; ${trimmed}`, command);
  }
});

test("every other command is left as it is", () => {
  const others = [
    "git status",
    "npm test -- --watch",
    "npm testing",
    "npm",
    "cd web",
    "npm test && git push",
    "echo 'npm test'",
    // Already piped, redirected or in the background.
    "npm test | tail -5",
    "npm test 2>&1 | grep fail",
    "npm test > out.txt",
    "npm test 2>/dev/null",
    "npm test &",
    "npm test || true",
    // Anything harder to read with certainty.
    "(npm test)",
    "{ npm test; }",
    "cd $(git rev-parse --show-toplevel) && npm test",
    'cd "$HOME" && npm test',
    'cd "a\\" && npm test',
    "cd my\\ repo && npm test",
    "npm test # all of them",
    "cd web\nnpm test",
    "npm test &&",
    "npm test;; npm ci",
    "npm test '",
    "! npm test",
    "time npm test",
    "",
  ];
  for (const command of others) assert.equal(trimChecks(command, CHECKS), null, command);
  assert.equal(trimChecks("npm test", []), null);
});

test("a check that changes the shell it runs in, or is more than a program, isn't piped", () => {
  const checks = [
    ". .venv/bin/activate && pytest",
    "export CI=1",
    "X=1",
    "for f in a b; do npm test; done",
    "npm test | tee log.txt",
  ];
  for (const command of [...checks, "pytest", "npm test", "for f in a b", "done"]) {
    assert.equal(trimChecks(command, checks), null, command);
  }
  const withVariable = "CI=1 npm test";
  assert.equal(trimChecks(withVariable, [withVariable]), `set -o pipefail; ${withVariable} ${CUT}`);
});

/** The shells Claude Code's Bash tool runs commands in that are here: Git Bash on Windows. */
function shells(): string[] {
  if (process.platform !== "win32") return ["/bin/bash", "/bin/zsh"].filter(existsSync);
  // Not `bash` from the PATH, which can be the one that starts WSL.
  const git = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  return [path.resolve(git, "../../../bin/bash.exe")];
}

/** A check that prints 300 numbered lines, the last to stderr, and exits with `code`. */
function noisyCheck(name: string, code: number): string {
  const script = `for (let i = 1; i < 300; i++) console.log("${name} " + i);
process.stdout.write("", () => { console.error("${name} FAILED here"); process.exitCode = ${code}; });`;
  writeFileSync(path.join(ROOT, `${name}.cjs`), script);
  return `node ${name}.cjs`;
}

test("a failing check still fails, and shows its failure, in the shells Claude Code uses", () => {
  const good = noisyCheck("good", 0);
  const bad = noisyCheck("bad", 3);
  mkdirSync(path.join(ROOT, "sub"));
  const run = (shell: string, command: string) => {
    const trimmed = trimChecks(command, [good, bad, "node ../good.cjs"]);
    assert.ok(trimmed, command);
    const original = spawnSync(shell, ["-c", command], { cwd: ROOT, encoding: "utf8" });
    // `pwd` shows where the agent's shell is left.
    const script = `${trimmed}\ncode=$?; pwd; exit $code`;
    const result = spawnSync(shell, ["-c", script], { cwd: ROOT, encoding: "utf8" });
    assert.equal(result.status, original.status, `${shell}: ${command}`);
    const lines = result.stdout.trim().split(/\r?\n/);
    return { status: result.status, folder: lines.pop(), lines };
  };
  assert.ok(shells().length);
  for (const shell of shells()) {
    const failed = run(shell, bad);
    assert.equal(failed.status, 3);
    assert.equal(failed.lines.length, 100);
    assert.equal(failed.lines.at(-1), "bad FAILED here");

    const chained = run(shell, `${good} && ${bad}`);
    assert.equal(chained.status, 3);
    assert.equal(chained.lines.length, 200);

    // What follows a failure still doesn't run.
    const stopped = run(shell, `${bad} && ${good}`);
    assert.equal(stopped.status, 3);
    assert.ok(!stopped.lines.some((line) => line.startsWith("good")));

    const moved = run(shell, "cd sub && node ../good.cjs");
    assert.equal(moved.status, 0);
    assert.match(moved.folder ?? "", /[\\/]sub$/);
  }
});

test("the hook changes the command and nothing else, and approves nothing", () => {
  const tool_input = { command: "npm test", description: "Run the tests", timeout: 5000 };
  const reply = hookReply({ tool_name: "Bash", tool_input }, CHECKS) as {
    hookSpecificOutput: Record<string, unknown>;
  };
  const { additionalContext, ...output } = reply.hookSpecificOutput;
  // With a permissionDecision, such as "allow", it would answer for the user.
  assert.deepEqual(output, {
    hookEventName: "PreToolUse",
    updatedInput: { ...tool_input, command: `set -o pipefail; npm test ${CUT}` },
  });
  assert.match(String(additionalContext), /last 100 lines/);
  assert.equal(hookReply({ tool_name: "Bash", tool_input: { command: "ls" } }, CHECKS), null);
  assert.equal(hookReply({ tool_name: "PowerShell", tool_input }, CHECKS), null);
});

/** The hook as Claude Code starts it: the program and its arguments, with no shell. */
function runHook(args: string[], input: string) {
  return spawnSync(process.execPath, args, { input, encoding: "utf8" });
}
const call = (command: string) =>
  JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: ROOT });

test("the hook runs by its full path from a folder with spaces, with the run's checks", () => {
  const folder = path.join(ROOT, "my app");
  mkdirSync(path.dirname(path.join(folder, APP_FILE)), { recursive: true });
  const [entry] = unattendedSettings(CHECKS, folder).claude.hooks.PreToolUse;
  const [hook] = entry?.hooks ?? [];
  assert.ok(hook);
  assert.equal(entry?.matcher, "Bash");
  assert.equal(hook.command, process.execPath);
  const [script = "", ...rest] = hook.args;
  assert.ok(path.isAbsolute(script) && existsSync(script));

  const copy = path.join(folder, "trim-checks.ts");
  copyFileSync(script, copy);
  const args = [copy, ...rest];
  for (const check of ["npm test", 'npx prettier --check "src/**/*.ts"']) {
    const { status, stdout } = runHook(args, call(check));
    assert.equal(status, 0);
    assert.ok(stdout.includes("tail -n 100"), check);
  }
  assert.equal(runHook(args, call("git status")).stdout, "");

  // The app orchestrator's setup agent writes the checks as it works.
  assert.equal(runHook(args, call("make check")).stdout, "");
  writeFileSync(path.join(folder, APP_FILE), JSON.stringify({ checks: ["make check"] }));
  assert.ok(runHook(args, call("make check")).stdout.includes("tail -n 100"));
});

test("a hook that can't do its work lets the command run as it was", () => {
  const script = unattendedSettings([], ROOT).claude.hooks.PreToolUse[0]?.hooks[0]?.args[0] ?? "";
  const runs: [string[], string][] = [
    [[script, '["npm test"]'], "not json"],
    [[script, '["npm test"]'], "null"],
    [[script, "not json"], call("npm test")],
    [[script], call("npm test")],
  ];
  for (const [args, input] of runs) {
    const { status, stdout } = runHook(args, input);
    // Exit code 2 would block the command.
    assert.equal(status, 0);
    assert.equal(stdout, "");
  }
});
