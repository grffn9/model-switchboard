import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ExecError, execText, shellCheck } from "../src/commands.ts";

// A real path, since macOS reports its temp folder's /private path as the cwd.
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "switchboard-commands-")));
after(() => rmSync(dir, { recursive: true, force: true }));

// The same double-quoted command runs in cmd.exe on Windows and sh elsewhere.
const node = (code: string) => `"${process.execPath}" -e "${code}"`;
const signal = new AbortController().signal;
const baseEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };

test("execText runs a program without a shell, feeding it stdin, in the folder given", async () => {
  const input = "body;$(not run)|";
  const out = await execText(
    process.execPath,
    ["-e", "process.stdout.write(process.cwd() + '>'); process.stdin.pipe(process.stdout)"],
    { cwd: dir, input },
  );
  assert.equal(out, `${dir}>${input}`);
});

test("execText fails with the end of what the program printed", async () => {
  await assert.rejects(
    execText(
      process.execPath,
      ["-e", "console.error('first'); console.error('not signed in'); process.exit(4)"],
      { cwd: dir },
    ),
    (error: unknown) => {
      assert.ok(error instanceof ExecError);
      assert.match(error.message, /failed: first not signed in$/);
      assert.match(error.output, /^first\r?\nnot signed in$/);
      return true;
    },
  );
});

test("a check passes on exit 0 and fails with its exit code and output", async () => {
  const check = shellCheck(baseEnv);
  const passed = await check(node("console.log('ok')"), dir, signal);
  assert.deepEqual([passed.ok, passed.code, passed.output.trim()], [true, 0, "ok"]);
  const failed = await check(node("console.error('broken'); process.exit(3)"), dir, signal);
  assert.deepEqual([failed.ok, failed.code, failed.output.trim()], [false, 3, "broken"]);
});

test("checks run without API keys or GitHub tokens, since they run the agent's code", async () => {
  const check = shellCheck({
    ...baseEnv,
    OPENAI_API_KEY: "sk-secret",
    GH_TOKEN: "gh-secret",
    KEEP_ME: "kept",
  });
  const env = "[process.env.OPENAI_API_KEY, process.env.GH_TOKEN, process.env.KEEP_ME]";
  const result = await check(node(`console.log(${env}.join('/'))`), dir, signal);
  assert.equal(result.output.trim(), "//kept");
});

/**
 * A check whose shell starts node, which starts another node that writes `late` after 2.5 s.
 * Ending only the shell would leave that grandchild running.
 */
function treeCheck(name: string): { command: string; late: string } {
  const late = path.join(dir, `${name}-late.txt`);
  const script = path.join(dir, `${name}.cjs`);
  const grandchild = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(late)}, "x"), 2500)`;
  writeFileSync(
    script,
    [
      `const { spawn } = require("node:child_process");`,
      `spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" });`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
  );
  return { command: `"${process.execPath}" "${script}"`, late };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a check that times out is ended along with everything it started", async () => {
  const { command, late } = treeCheck("timeout");
  const started = Date.now();
  const result = await shellCheck(baseEnv, 1_000, 200)(command, dir, signal);
  assert.equal(result.ok, false);
  assert.equal(result.code, null);
  assert.match(result.output, /Timed out after 1 second\.$/);
  assert.ok(Date.now() - started < 2_400, "it resolved before the grandchild's write");
  await sleep(3_000 - (Date.now() - started));
  assert.equal(existsSync(late), false, "the grandchild was ended too");
});

test("stopping a check ends everything it started", async () => {
  const { command, late } = treeCheck("abort");
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 300);
  const result = await shellCheck(baseEnv, 60_000, 200)(command, dir, controller.signal);
  assert.equal(result.ok, false);
  assert.match(result.output, /Stopped\.$/);
  await sleep(3_000 - (Date.now() - started));
  assert.equal(existsSync(late), false);
});

// Windows has no process groups: taskkill /T ends the tree, which the tests above cover.
test(
  "on macOS and Linux, a process that ignores SIGTERM and outlives the shell is still ended",
  { skip: process.platform === "win32" && "no process groups on Windows" },
  async () => {
    const late = path.join(dir, "stubborn-late.txt");
    const script = path.join(dir, "stubborn.cjs");
    writeFileSync(
      script,
      [
        `process.on("SIGTERM", () => {});`,
        `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(late)}, "x"), 2500);`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    // Its output goes elsewhere, so the shell's pipes close as soon as the shell exits.
    const command = `"${process.execPath}" "${script}" > /dev/null 2>&1 & sleep 30`;
    const started = Date.now();
    const result = await shellCheck(baseEnv, 1_000, 200)(command, dir, signal);
    assert.equal(result.ok, false);
    assert.match(result.output, /Timed out after 1 second\.$/);
    await sleep(3_000 - (Date.now() - started));
    assert.equal(existsSync(late), false, "the process that ignored SIGTERM was killed");
  },
);

test(
  "on macOS and Linux, processes a passing check leaves running are ended before it resolves",
  { skip: process.platform === "win32" && "no process groups on Windows" },
  async () => {
    const late = path.join(dir, "leftover-late.txt");
    const script = path.join(dir, "leftover.cjs");
    writeFileSync(
      script,
      `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(late)}, "x"), 1500);`,
    );
    const command = `"${process.execPath}" "${script}" > /dev/null 2>&1 &`;
    const started = Date.now();
    const result = await shellCheck(baseEnv, 60_000, 200)(command, dir, signal);
    assert.equal(result.ok, true);
    assert.match(result.output, /It left processes running, which were ended\.$/);
    await sleep(2_000 - (Date.now() - started));
    assert.equal(existsSync(late), false);
  },
);
