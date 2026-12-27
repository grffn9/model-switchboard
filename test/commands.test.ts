import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, mock, test } from "node:test";
import {
  cleaningOutput,
  cleaningPosts,
  ExecError,
  execText,
  gitInTurn,
  killTree,
  processStat,
  shellCheck,
} from "../src/commands.ts";
import type { CheckOutcome, Exec, KillTree } from "../src/commands.ts";

// A real path, since macOS reports its temp folder's /private path as the cwd.
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "switchboard-commands-")));
// Windows may still hold a file of a process that just ended, so removal tries again.
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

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

test("a program that ends without reading its stdin is judged by its own result", async () => {
  // More than a pipe holds, so the write is still going when the program has ended and closed it.
  const input = "x".repeat(4 * 1024 * 1024);
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  try {
    for (let run = 0; run < 5; run++) {
      const out = await execText(process.execPath, ["-e", "process.stdout.write('done')"], {
        cwd: dir,
        input,
      });
      assert.equal(out, "done");
      await assert.rejects(
        execText(process.execPath, ["-e", "console.error('refused'); process.exit(2)"], {
          cwd: dir,
          input,
        }),
        (error: unknown) => error instanceof ExecError && /failed: refused$/.test(error.message),
      );
    }
    // A failed write can be reported after the program's result, so give it time to show.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  assert.deepEqual(uncaught, []);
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
 * Time a stopped check's processes get to end before it reports they didn't: the check waits up
 * to three of these. Generous, since ending a process tree is slow on a busy machine, and a
 * check's tree that ends in time doesn't wait for it.
 */
const GRACE_MS = 2_000;

// Taken before any test puts setTimeout on a mock clock, so waiting always takes real time.
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

/**
 * Whether a process is still running. Signal 0 only asks, on every OS. On Linux it also finds a
 * process that has ended but not been collected yet, which has stopped all the same: a check's
 * processes are collected by init once their parents are gone, and in some containers init does
 * that only every second or two.
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform !== "linux") return true;
  try {
    return processStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.running ?? true;
  } catch {
    // Collected since it was asked about.
    return false;
  }
}

/** Waits until `ready` holds, checking every 50 ms, or fails after `ms`. */
async function until(ready: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await sleep(50);
  }
}

/**
 * The pids written to `files` by processes that started. A file just made may still be empty, and
 * signalling pid 0 would end this test's own process group.
 */
function pidsIn(files: string[]): number[] {
  return files
    .filter((file) => existsSync(file))
    .map((file) => Number(readFileSync(file, "utf8")))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/**
 * Runs `body` with processes that write their pids to `files`, then kills any still running.
 * A check that fails to end them would otherwise keep this test file from exiting, since they
 * hold its output open, and the failure would show as a hang.
 */
async function killingAfter(files: string[], body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } finally {
    for (const pid of pidsIn(files)) {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  }
}

/** Asserts that every process that wrote one of `files` started and has ended. */
async function assertEnded(files: string[], what: string): Promise<void> {
  const pids = pidsIn(files);
  assert.equal(pids.length, files.length, `${what} started and wrote a pid`);
  await until(() => pids.every((pid) => !alive(pid)), 5_000, `${what} ended`);
}

/**
 * A check whose shell starts node, which starts another node. Each writes its pid to a file and
 * runs until it is killed, the grandchild last. Ending only the shell leaves both running, and
 * ending only the child leaves the grandchild: on Windows, where Node otherwise ends the processes
 * it started when it exits, the grandchild is detached.
 */
function treeCheck(name: string): {
  command: string;
  script: string;
  files: string[];
  grandchild: string;
} {
  const child = path.join(dir, `${name}-child.pid`);
  const grandchild = path.join(dir, `${name}-grandchild.pid`);
  const script = path.join(dir, `${name}.cjs`);
  const writePid = (file: string) =>
    `require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid));`;
  writeFileSync(
    script,
    [
      writePid(child),
      `const { spawn } = require("node:child_process");`,
      `spawn(process.execPath, ["-e", ${JSON.stringify(`${writePid(grandchild)} setInterval(() => {}, 1000)`)}], { stdio: "inherit", detached: process.platform === "win32" });`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
  );
  const command = `"${process.execPath}" "${script}"`;
  return { command, script, files: [child, grandchild], grandchild };
}

/**
 * A check whose shell starts node, which starts another node and exits once that one is running,
 * leaving it without a parent. With `then`, the shell goes on to run that command, which may
 * write its own pid to `waiter`. `taskkill /T` walks a tree by parent pid, so it can't reach the
 * grandchild once its parent has gone.
 */
function orphanCheck(
  name: string,
  then?: string,
): { command: string; child: string; grandchild: string } {
  const child = path.join(dir, `${name}-child.pid`);
  const grandchild = path.join(dir, `${name}-grandchild.pid`);
  const script = path.join(dir, `${name}.cjs`);
  writeFileSync(
    script,
    [
      `const fs = require("node:fs");`,
      `fs.writeFileSync(${JSON.stringify(child)}, String(process.pid));`,
      // Its output goes nowhere, so it doesn't keep the shell's pipes open. On Windows Node ends
      // the processes it started when it exits, unless they are detached; elsewhere detaching
      // would take the grandchild out of the check's process group, which a program that
      // starts a background process doesn't do.
      `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(grandchild)}, String(process.pid)); setInterval(() => {}, 1000)`)}], { stdio: "ignore", detached: process.platform === "win32" });`,
      `const started = () => fs.existsSync(${JSON.stringify(grandchild)}) && fs.readFileSync(${JSON.stringify(grandchild)}, "utf8") !== "";`,
      `const timer = setInterval(() => started() && (clearInterval(timer), process.exit(0)), 20);`,
    ].join("\n"),
  );
  const command = `"${process.execPath}" "${script}"`;
  return { command: then ? `${command} && ${then}` : command, child, grandchild };
}

/** A command that writes its pid to `file` and runs until it is killed. */
function waiterCommand(file: string): string {
  return node(
    `require('node:fs').writeFileSync(${JSON.stringify(file).replaceAll('"', "'")}, String(process.pid)); setInterval(() => {}, 1000)`,
  );
}

test("a check that times out is ended along with everything it started", async () => {
  // The limit runs on a mock clock, which moves on once the whole tree is up: a busy machine can
  // take longer to start it than any real limit short enough for a test.
  const { command, files, grandchild } = treeCheck("timeout");
  await killingAfter(files, async () => {
    const check = shellCheck(baseEnv, 5_000, GRACE_MS);
    let running: Promise<CheckOutcome>;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      running = check(command, dir, signal);
      await until(() => pidsIn([grandchild]).length > 0, 30_000, "the grandchild started");
    } finally {
      // Timed out even if the tree didn't start, so the check can't hold this file open. Ending
      // the tree then goes on the real clock.
      mock.timers.tick(5_000);
      mock.timers.reset();
    }
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.code, null);
    assert.match(result.output, /Timed out after 5 seconds\.$/);
    await assertEnded(files, "the check's node processes");
  });
});

test("a program that runs past its time limit is ended, and fails saying so", async () => {
  // On the mock clock for the same reason as above: it moves on once the program is up.
  const { script, files, grandchild } = treeCheck("exec-timeout");
  await killingAfter(files, async () => {
    let failed: Promise<unknown>;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const running = execText(process.execPath, [script], { cwd: dir, timeoutMs: 4_000 });
      failed = running.then(
        () => null,
        (error: unknown) => error,
      );
      await until(() => pidsIn([grandchild]).length > 0, 30_000, "the grandchild started");
    } finally {
      mock.timers.tick(4_000);
      mock.timers.reset();
    }
    const error = await failed;
    assert.ok(error instanceof ExecError);
    assert.match(error.message, /timed out after 4 seconds$/);
    // On Windows a program on the PATH can be a shim that runs the real one, which is ended too.
    const ended = process.platform === "win32" ? files : files.filter((f) => f !== grandchild);
    await assertEnded(ended, "the program");
  });
});

test("stopping a check ends everything it started", async () => {
  const { command, files, grandchild } = treeCheck("abort");
  await killingAfter(files, async () => {
    const controller = new AbortController();
    const running = shellCheck(baseEnv, 5 * 60_000, GRACE_MS)(command, dir, controller.signal);
    // Stopped once the whole tree is up. On Windows the job is compiled before that, and on a busy
    // machine it all has taken over 30 seconds. The check's own limit is longer than this wait, so
    // it can't be what ends the tree.
    await until(() => pidsIn([grandchild]).length > 0, 2 * 60_000, "the grandchild started");
    controller.abort();
    const result = await running;
    assert.equal(result.ok, false);
    assert.match(result.output, /Stopped\.$/);
    await assertEnded(files, "the check's node processes");
  });
});

test("stopping a check ends a process whose parent exited before the stop", async () => {
  const waiter = path.join(dir, "orphan-stop-waiter.pid");
  const { command, child, grandchild } = orphanCheck("orphan-stop", waiterCommand(waiter));
  await killingAfter([child, grandchild, waiter], async () => {
    const controller = new AbortController();
    const running = shellCheck(baseEnv, 60_000, GRACE_MS)(command, dir, controller.signal);
    // The shell has moved on to the waiter, so the child that started the grandchild has exited.
    await until(() => pidsIn([waiter]).length > 0, 30_000, "the waiter started");
    const [childPid] = pidsIn([child]);
    assert.ok(childPid, "the child wrote its pid");
    await until(() => !alive(childPid), 5_000, "the child exited");
    const [grandchildPid] = pidsIn([grandchild]);
    assert.ok(grandchildPid && alive(grandchildPid), "the grandchild outlived its parent");
    controller.abort();
    const result = await running;
    assert.equal(result.ok, false);
    assert.match(result.output, /Stopped\.$/);
    await assertEnded([grandchild, waiter], "the orphaned grandchild and the waiter");
  });
});

test("a passing check's process whose parent exited is ended before the check resolves", async () => {
  const { command, child, grandchild } = orphanCheck("orphan-left");
  await killingAfter([child, grandchild], async () => {
    const result = await shellCheck(baseEnv, 60_000, GRACE_MS)(command, dir, signal);
    assert.equal(result.ok, true);
    assert.match(result.output, /It left processes running, which were ended\.$/);
    await assertEnded([grandchild], "the process it left behind");
  });
});

test("a check's command runs as typed, and sees nothing of how it was started", async () => {
  const check = shellCheck(baseEnv);
  const seen = node("console.log(process.env.SWITCHBOARD_GO ?? 'unset')");
  const both = await check(`${seen} && ${node("console.log('second')")}`, dir, signal);
  assert.deepEqual([both.ok, both.output.trim().split(/\r?\n/)], [true, ["unset", "second"]]);
  const either = await check(
    `${node("process.exit(2)")} || ${node("console.log('rescued')")}`,
    dir,
    signal,
  );
  assert.deepEqual([either.ok, either.output.trim()], [true, "rescued"]);
  const failing = await check(
    `${node("console.log('first')")} && ${node("process.exit(5)")}`,
    dir,
    signal,
  );
  assert.deepEqual([failing.ok, failing.code], [false, 5]);
});

test("the time a stopped check's processes get counts from when the stop was sent", async () => {
  // On Windows the stop is sent by taskkill, which on a busy machine can take longer than three
  // grace periods to start and walk the tree. That is no sign the processes won't end. Here the
  // stop is held back for five, on a mock clock: on a real one, the time the real taskkill then
  // takes would count too, and how long that is depends on what else the machine is doing.
  const { promise: heldBack, resolve: send } = Promise.withResolvers<void>();
  const slowKill: KillTree = async (child, kind) => {
    await heldBack;
    await killTree(child, kind);
  };
  const { command, files, grandchild } = treeCheck("slow-stop");
  await killingAfter(files, async () => {
    const controller = new AbortController();
    const check = shellCheck(baseEnv, 60_000, GRACE_MS, slowKill);
    let resolved = false;
    const running = check(command, dir, controller.signal).finally(() => (resolved = true));
    await until(() => pidsIn([grandchild]).length > 0, 30_000, "the grandchild started");
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      controller.abort();
      // One at a time, since a timer that another one sets counts from the end of the tick.
      for (let period = 1; period <= 5; period++) mock.timers.tick(GRACE_MS);
    } finally {
      mock.timers.reset();
    }
    send();
    // The check's own limit went with the mock clock, so this is the only one left.
    await until(() => resolved, 30_000, "the check resolved");
    const result = await running;
    assert.match(result.output, /Stopped\.$/);
    await assertEnded(files, "the check's node processes");
  });
});

// Without a limit it would hang, so the test has one.
test(
  "a stop that never reports being sent can't hold a check up for good",
  { timeout: 30_000 },
  async () => {
    const graceMs = 200;
    const neverSent: KillTree = () => new Promise(() => {});
    const { command, files, grandchild } = treeCheck("never-sent");
    await killingAfter(files, async () => {
      const controller = new AbortController();
      const check = shellCheck(baseEnv, 60_000, graceMs, neverSent);
      const running = check(command, dir, controller.signal);
      await until(() => pidsIn([grandchild]).length > 0, 30_000, "the grandchild started");
      controller.abort();
      const result = await running;
      assert.match(result.output, /Stopped, and it didn't stop\.$/);
    });
  },
);

// Windows has no process groups: taskkill /T ends the tree, which the tests above cover.
test(
  "on macOS and Linux, a process that ignores SIGTERM and outlives the shell is still ended",
  { skip: process.platform === "win32" && "no process groups on Windows" },
  async () => {
    const pidFile = path.join(dir, "stubborn.pid");
    const script = path.join(dir, "stubborn.cjs");
    writeFileSync(
      script,
      [
        `process.on("SIGTERM", () => {});`,
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    await killingAfter([pidFile], async () => {
      // Its output goes elsewhere, so the shell's pipes close as soon as the shell exits.
      const command = `"${process.execPath}" "${script}" > /dev/null 2>&1 & sleep 30`;
      const controller = new AbortController();
      const running = shellCheck(baseEnv, 60_000, GRACE_MS)(command, dir, controller.signal);
      await until(() => pidsIn([pidFile]).length > 0, 30_000, "the stubborn process started");
      controller.abort();
      const result = await running;
      assert.equal(result.ok, false);
      assert.match(result.output, /Stopped\.$/);
      await assertEnded([pidFile], "the process that ignored SIGTERM");
    });
  },
);

test(
  "on macOS and Linux, processes a passing check leaves running are ended before it resolves",
  { skip: process.platform === "win32" && "no process groups on Windows" },
  async () => {
    const pidFile = path.join(dir, "leftover.pid");
    const script = path.join(dir, "leftover.cjs");
    writeFileSync(
      script,
      [
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    await killingAfter([pidFile], async () => {
      // The shell exits once the process it leaves behind has started.
      const command = `"${process.execPath}" "${script}" > /dev/null 2>&1 & while [ ! -s "${pidFile}" ]; do sleep 0.05; done`;
      const result = await shellCheck(baseEnv, 60_000, GRACE_MS)(command, dir, signal);
      assert.equal(result.ok, true);
      assert.match(result.output, /It left processes running, which were ended\.$/);
      await assertEnded([pidFile], "the process it left behind");
    });
  },
);

test("a process's group and whether it runs are read from Linux's /proc", () => {
  assert.deepEqual(processStat("41 (node) S 1 40 40 0 -1"), { group: 40, running: true });
  assert.deepEqual(processStat("42 (sh) Z 1 40 40 0 -1"), { group: 40, running: false });
  // A program's name may hold spaces and brackets.
  assert.deepEqual(processStat("43 (a) Z (b) R 1 7 7 0"), { group: 7, running: true });
  for (const other of ["", "nonsense", "44 (x)"]) assert.equal(processStat(other), null);
});

test(
  "on Linux, a check doesn't wait for a process that has ended but that nothing has collected",
  { skip: process.platform !== "linux" && "reads Linux's /proc" },
  async () => {
    // The subshell leaves a child in the check's group, then becomes a program in a group of its
    // own that never collects it, so it stays a zombie until that program ends.
    const command = "(sleep 0.1 & exec setsid sleep 5) > /dev/null 2>&1 & sleep 0.5; echo checked";
    const started = Date.now();
    const result = await shellCheck(baseEnv, 60_000, 1_000)(command, dir, signal);
    assert.deepEqual([result.ok, result.output.trim()], [true, "checked"]);
    assert.ok(Date.now() - started < 2_500, "it didn't wait for the grace periods");
  },
);

test("git commands that lock what worktrees share run in turn, and others as they come", async () => {
  const log: string[] = [];
  const exec = gitInTurn(async (file, args) => {
    const what = `${file} ${args[0]}`;
    log.push(`start ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    log.push(`end ${what}`);
    if (args[1] === "fails") throw new ExecError("git fetch failed", "");
    return what;
  });
  const options = { cwd: dir };
  const fetching = exec("git", ["fetch", "fails"], options);
  const pushing = exec("git", ["push"], options);
  const diffing = exec("git", ["diff"], options);
  const viewing = exec("gh", ["fetch"], options);
  await assert.rejects(fetching, ExecError);
  assert.equal(await pushing, "git push", "one that fails doesn't stop the next");
  await Promise.all([diffing, viewing]);
  assert.ok(log.indexOf("start git push") > log.indexOf("end git fetch"));
  assert.ok(log.indexOf("start git diff") < log.indexOf("end git fetch"));
  assert.ok(log.indexOf("start gh fetch") < log.indexOf("end git fetch"));
});

test("a git command with a -c setting before it runs in turn, and fails, under its own name", async () => {
  const log: string[] = [];
  const exec = gitInTurn(async (_file, args) => {
    log.push(`start ${args.at(-1)}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    log.push(`end ${args.at(-1)}`);
    return "";
  });
  const setting = ["-c", "status.showUntrackedFiles=normal"];
  await Promise.all([
    exec("git", ["fetch"], { cwd: dir }),
    exec("git", [...setting, "worktree", "remove"], { cwd: dir }),
    exec("git", [...setting, "status"], { cwd: dir }),
  ]);
  assert.ok(log.indexOf("start remove") > log.indexOf("end fetch"));
  assert.ok(log.indexOf("start status") < log.indexOf("end fetch"));
  await assert.rejects(
    execText("git", [...setting, "worktree", "remove", "nowhere"], { cwd: dir }),
    /^ExecError: git worktree failed: /,
  );
  // Another program's -c is its own, such as a shell's.
  await assert.rejects(
    execText(process.execPath, ["-c", "no-such-script.js"], { cwd: dir }),
    / -c failed: /,
  );
});

test("a secret is taken out of what gh and git publish, and out of nothing else", async () => {
  const secret = "Ab3dEf6hIj9kLm2nOp5q";
  const calls: { file: string; args: string[]; input?: string }[] = [];
  const run: Exec = async (file, args, { input }) => {
    calls.push({ file, args, input });
    return secret;
  };
  const exec = cleaningPosts((text) => text.replaceAll(secret, "[key]"), run);
  const said = `notes --token ${secret} failed`;
  const create = ["pr", "create", "--head", secret, "--title", said, "--body-file", "-"];
  // What a command prints is still given back as it is.
  assert.equal(await exec("gh", create, { cwd: dir, input: said }), secret);
  await exec("git", ["commit", "-m", said], { cwd: dir });
  await exec("git", ["check-attr", "--stdin"], { cwd: dir, input: secret });
  await exec("git", ["branch", "-m", secret], { cwd: dir });
  const clean = "notes --token [key] failed";
  assert.deepEqual(calls, [
    {
      file: "gh",
      args: ["pr", "create", "--head", secret, "--title", clean, "--body-file", "-"],
      input: clean,
    },
    { file: "git", args: ["commit", "-m", clean], input: undefined },
    { file: "git", args: ["check-attr", "--stdin"], input: secret },
    { file: "git", args: ["branch", "-m", secret], input: undefined },
  ]);
});

test("what a failed command printed is cleaned before its error is shortened", async () => {
  const exec = cleaningPosts((text) => text.replaceAll("s3cret", "[key]"), execText);
  // The error keeps the last 500 characters, which here start inside the secret.
  const code = "console.error('s3cret' + 'x'.repeat(497)); process.exit(1)";
  await assert.rejects(exec(process.execPath, ["-e", code], { cwd: dir }), (error: ExecError) => {
    assert.match(error.message, /failed: ey\]x+$/);
    assert.match(error.output, /^\[key\]x+$/);
    return true;
  });
});

test("what a check prints is cleaned, and its result kept", async () => {
  const clean = (text: string) => text.replaceAll("s3cret", "[key]");
  const check = cleaningOutput(clean, shellCheck(baseEnv));
  const outcome = await check(node("console.log('s3cret'); process.exit(3)"), dir, signal);
  assert.deepEqual(
    { ...outcome, output: outcome.output.trim() },
    { ok: false, code: 3, output: "[key]" },
  );
});
