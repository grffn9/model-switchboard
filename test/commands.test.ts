import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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
