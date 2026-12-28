import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs, {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { defaultRoot, install, placeFiles, systemEntries } from "../src/installed/install.ts";
import { takeInstallRoot } from "../src/installed/root.ts";
import {
  browserEnv,
  installPaths,
  nodeName,
  open,
  problemPage,
  readCurrent,
  run,
  stop,
  whenReady,
  writeCurrent,
} from "../src/installed/supervisor.ts";
import type { RunOptions } from "../src/installed/supervisor.ts";
import {
  ARCHIVE_FOLDER,
  archiveName,
  isNewer,
  parseRelease,
  Updater,
  updatesOn,
} from "../src/installed/update.ts";
import { pathRefresher, userPath } from "../src/installed/user-path.ts";
import { launcherEnv } from "../src/open-browser.ts";
import { freePort } from "./helpers.ts";

/**
 * How long a wait for something that starts processes may take before it counts as hung. A busy
 * machine has taken over 7 seconds to start one Node, and some waits here cover several.
 */
const SLOW_START_MS = 2 * 60_000;

/** Stops the supervisor running in a folder, which has to end before the folder can go. */
const stops = new Map<string, () => Promise<void>>();

function tempRoot(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ms-")));
  t.after(async () => {
    await stops.get(dir)?.();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return dir;
}

/** Puts a version in place whose main.ts is `script`, and returns its folder. */
function addVersion(root: string, version: string, script: string): string {
  const folder = path.join(installPaths(root).versions, version);
  mkdirSync(path.join(folder, "src"), { recursive: true });
  writeFileSync(path.join(folder, "package.json"), JSON.stringify({ version, type: "module" }));
  writeFileSync(path.join(folder, "src", "main.ts"), script);
  return folder;
}

const current = (version: string) => ({ version, previous: null, pending: false, failed: null });

/** A stand-in for the dashboard: says it's ready at `url`, and ends when told to stop. */
const answers = (url: string) => `
import { writeFileSync } from "node:fs";
process.on("message", (message) => {
  if (message !== "stop") return;
  writeFileSync("stopped", process.env.SWITCHBOARD_INSTALL ?? "");
  process.exit(0);
});
process.send({ ready: ${JSON.stringify(url)} });
`;

/** Runs the supervisor until the test's folder is removed. */
function supervise(root: string, options: RunOptions = {}) {
  const controller = new AbortController();
  const done = run(root, {
    signal: controller.signal,
    retryMs: 20,
    readyMs: SLOW_START_MS,
    undoMs: 0,
    tickMs: 20,
    stopMs: 15_000,
    ...options,
  });
  stops.set(root, async () => {
    controller.abort();
    await done;
  });
  return done;
}

async function until(check: () => boolean, what: string, timeoutMs = SLOW_START_MS): Promise<void> {
  const limit = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > limit) assert.fail(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("where it's installed is taken out of the environment its CLIs inherit", () => {
  const env: Record<string, string | undefined> = { SWITCHBOARD_INSTALL: " /somewhere " };
  assert.equal(takeInstallRoot(env), path.resolve("/somewhere"));
  assert.equal("SWITCHBOARD_INSTALL" in env, false);
  assert.equal(takeInstallRoot({}), null);
});

test("the supervisor starts the installed version, says where it is and stops it cleanly", async (t) => {
  const root = tempRoot(t);
  const folder = addVersion(root, "1.0.0", answers("http://localhost:1"));
  writeCurrent(installPaths(root).current, current("1.0.0"));
  const done = supervise(root);
  assert.equal(await whenReady(root, 20_000), "http://localhost:1");
  // A second one leaves the first alone.
  await run(root);
  assert.equal(await whenReady(root, 20_000), "http://localhost:1");
  assert.equal(await stop(root), true);
  await done;
  // It was told, not killed, and knew where it was installed.
  assert.equal(readFileSync(path.join(folder, "stopped"), "utf8"), root);
});

test("stopping what isn't running works, and nothing is ready", async (t) => {
  const root = tempRoot(t);
  assert.equal(await stop(root), true);
  assert.equal(await whenReady(root, 100), null);
});

test("opening it gives the dashboard your shell's API keys, and the browser none", async (t) => {
  const root = tempRoot(t);
  const paths = installPaths(root);
  const folder = addVersion(
    root,
    "1.0.0",
    `import { writeFileSync } from "node:fs";
writeFileSync("key", process.env.SWITCHBOARD_TEST_API_KEY ?? "");
${READY}`,
  );
  writeCurrent(paths.current, current("1.0.0"));
  // As the installer does it, so this also fails if the supervisor needs a file it can't reach.
  copyFileSync(process.execPath, paths.node);
  chmodSync(paths.node, 0o755);
  copyFileSync(
    path.join(import.meta.dirname, "..", "src", "installed", "supervisor.ts"),
    paths.supervisor,
  );
  stops.set(root, async () => {
    await stop(root);
  });

  process.env.SWITCHBOARD_TEST_API_KEY = "secret";
  process.env.SWITCHBOARD_TEST_PLAIN = "plain";
  const browsers: { args: string[]; options: SpawnOptions }[] = [];
  const real = childProcess.spawn;
  t.mock.method(childProcess, "spawn", (command: string, args: string[], options: SpawnOptions) => {
    if (command === paths.node) return real(command, args, options);
    browsers.push({ args, options });
    return Object.assign(new EventEmitter(), { unref() {} }) as unknown as ChildProcess;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await open(root, SLOW_START_MS), true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    delete process.env.SWITCHBOARD_TEST_API_KEY;
    delete process.env.SWITCHBOARD_TEST_PLAIN;
  }
  assert.equal(readFileSync(path.join(folder, "key"), "utf8"), "secret");
  assert.equal(browsers.length, 1);
  assert.equal(browsers[0]?.args.at(-1), "http://localhost:5");
  // Without an environment of its own it would get this process's.
  assert.ok(browsers[0]?.options.env, "the browser gets the whole environment");
  assert.equal(browsers[0].options.env.SWITCHBOARD_TEST_API_KEY, undefined);
  assert.equal(browsers[0].options.env.SWITCHBOARD_TEST_PLAIN, "plain");
});

test("the installed copy keeps from the browser all that the dashboard does", () => {
  const example = readFileSync(path.join(import.meta.dirname, "..", ".env.example"), "utf8");
  const lines = example.matchAll(/^(?:# )?([A-Z][A-Z0-9_]*)=/gm);
  const names = [...lines].map((match) => match[1] ?? "");
  assert.ok(names.includes("OPENAI_API_KEY"));
  const secrets = [
    "gemini_api_key",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_PROFILE",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CODEX_ACCESS_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ];
  const env = Object.fromEntries([...names, ...secrets].map((name) => [name, "x"]));
  const dashboard = launcherEnv(env);
  for (const name of Object.keys(browserEnv(env))) {
    assert.ok(name in dashboard, `the browser gets ${name}`);
  }
  for (const name of secrets) assert.equal(name in browserEnv(env), false, name);
});

test("a browser still gets what it needs to open", () => {
  const env = {
    Path: "C:\\Windows",
    HOME: "/home/me",
    DISPLAY: ":0",
    XAUTHORITY: "/run/user/1/xauth",
    WAYLAND_DISPLAY: "wayland-0",
    XDG_ACTIVATION_TOKEN: "x",
    XDG_RUNTIME_DIR: "/run/user/1",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
    KEYBOARD: "us",
  };
  assert.deepEqual(browserEnv(env), env);
});

test("a dashboard that crashes is started again", async (t) => {
  const root = tempRoot(t);
  addVersion(
    root,
    "1.0.0",
    `import { existsSync, writeFileSync } from "node:fs";
if (!existsSync("crashed")) { writeFileSync("crashed", ""); process.exit(1); }
${answers("http://localhost:2").replace(/^import.*$/m, "")}`,
  );
  writeCurrent(installPaths(root).current, current("1.0.0"));
  supervise(root);
  assert.equal(await whenReady(root, 20_000), "http://localhost:2");
});

/** Ends at once the way the dashboard does after putting version 2.0.0 in place. */
const updatesTo2 = (root: string) => `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(installPaths(root).current)}, JSON.stringify({
  version: "2.0.0", previous: "1.0.0", pending: true, failed: null,
}));
process.send({ ready: "http://localhost:1" });
process.exit(0);
`;

test("an update is started in place of the old version, and kept once it has kept running", async (t) => {
  const root = tempRoot(t);
  const { current: file } = installPaths(root);
  addVersion(root, "1.0.0", updatesTo2(root));
  addVersion(root, "2.0.0", answers("http://localhost:3"));
  writeCurrent(file, current("1.0.0"));
  supervise(root, { trialMs: 200 });
  await until(() => readCurrent(file)?.version === "2.0.0", "2.0.0 is in place");
  await until(() => {
    const now = readCurrent(file);
    return now?.version === "2.0.0" && !now.pending;
  }, "2.0.0 is kept");
  assert.equal(await whenReady(root, 20_000), "http://localhost:3");
  assert.deepEqual(readCurrent(file), {
    version: "2.0.0",
    previous: "1.0.0",
    pending: false,
    failed: null,
  });
});

const onTrial = { version: "2.0.0", previous: "1.0.0", pending: true, failed: null };

/** Puts a version in place that notes each of its starts first, and returns how often it has. */
function addCounted(root: string, version: string, script: string): () => number {
  const folder = addVersion(
    root,
    version,
    `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync("starts", "x");
const starts = readFileSync("starts", "utf8").length;
${script}`,
  );
  const file = path.join(folder, "starts");
  return () => (existsSync(file) ? readFileSync(file, "utf8").length : 0);
}

const READY = `process.on("message", () => process.exit(0));
process.send({ ready: "http://localhost:5" });`;

for (const [how, script] of [
  ["ends before it's ready", "process.exit(1);"],
  ["keeps ending soon after it's ready", `${READY} setTimeout(() => process.exit(1), 50);`],
] as const) {
  test(`an update that ${how} is undone after 3 tries, and not tried again`, async (t) => {
    const root = tempRoot(t);
    const { current: file } = installPaths(root);
    addVersion(root, "1.0.0", answers("http://localhost:4"));
    const starts = addCounted(root, "2.0.0", script);
    writeCurrent(file, onTrial);
    supervise(root);
    await until(() => readCurrent(file)?.version === "1.0.0", "1.0.0 is back");
    assert.equal(await whenReady(root, 20_000), "http://localhost:4");
    assert.deepEqual(readCurrent(file), { ...current("1.0.0"), failed: "2.0.0" });
    assert.equal(starts(), 3);
  });
}

test("an update that never gets ready is undone after 2 tries, and not tried again", async (t) => {
  const root = tempRoot(t);
  const { current: file } = installPaths(root);
  addVersion(root, "1.0.0", answers("http://localhost:4"));
  const starts = addCounted(root, "2.0.0", "setInterval(() => {}, 1000);");
  writeCurrent(file, onTrial);
  // The limit runs on a mock clock, which moves on once a try has noted its start. On a busy
  // machine a try can otherwise reach any limit short enough for a test before it runs at all.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const readyMs = 60_000;
  supervise(root, { readyMs });
  await until(() => starts() === 1, "2.0.0 starts");
  t.mock.timers.tick(readyMs);
  await until(() => starts() === 2, "2.0.0 is tried again");
  assert.deepEqual(readCurrent(file), onTrial);
  // Being stopped at the limit counts twice, since each try takes that long.
  t.mock.timers.tick(readyMs);
  await until(() => readCurrent(file)?.version === "1.0.0", "1.0.0 is back");
  assert.equal(await whenReady(root, SLOW_START_MS), "http://localhost:4");
  assert.deepEqual(readCurrent(file), { ...current("1.0.0"), failed: "2.0.0" });
  assert.equal(starts(), 2);
});

test("an update isn't undone sooner than a while after it first failed", async (t) => {
  const root = tempRoot(t);
  const { current: file } = installPaths(root);
  addVersion(root, "1.0.0", answers("http://localhost:4"));
  const starts = addCounted(root, "2.0.0", "process.exit(1);");
  writeCurrent(file, onTrial);
  const from = Date.now();
  supervise(root, { undoMs: 1_500 });
  await until(() => readCurrent(file)?.version === "1.0.0", "1.0.0 is back");
  assert.ok(Date.now() - from >= 1_500, "it was undone too soon");
  assert.ok(starts() >= 3, "it had fewer than three tries");
});

test("an update ended twice from outside, ready or not, is kept once it keeps running", async (t) => {
  const root = tempRoot(t);
  const { current: file } = installPaths(root);
  addVersion(root, "1.0.0", "");
  // As when the computer shuts down: once after it was ready, then again as it starts.
  const starts = addCounted(
    root,
    "2.0.0",
    `if (starts === 2) process.exit(1);
${READY}
if (starts === 1) setTimeout(() => process.exit(1), 50);`,
  );
  writeCurrent(file, onTrial);
  supervise(root, { trialMs: 1_000 });
  await until(() => starts() === 3, "it's tried a third time");
  // Still on trial, so it could yet be undone.
  assert.deepEqual(readCurrent(file), onTrial);
  await until(() => readCurrent(file)?.pending === false, "2.0.0 is kept");
  assert.deepEqual(readCurrent(file), { ...onTrial, pending: false });
});

test("stopping an update on trial isn't a failed try", async (t) => {
  const root = tempRoot(t);
  const { current: file } = installPaths(root);
  addVersion(root, "1.0.0", "");
  addVersion(root, "2.0.0", answers("http://localhost:5"));
  writeCurrent(file, onTrial);
  const done = supervise(root);
  await whenReady(root, 20_000);
  await stop(root);
  await done;
  assert.deepEqual(readCurrent(file), onTrial);
});

/** Holds this process up, and the supervisor in it, as the computer's sleep does. */
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test("the computer's sleep counts toward neither limit of an update on trial", async (t) => {
  const root = tempRoot(t);
  const { current: file } = installPaths(root);
  addVersion(root, "1.0.0", "");
  const wake = path.join(root, "wake");
  const starts = addCounted(
    root,
    "2.0.0",
    `while (!existsSync(${JSON.stringify(wake)})) await new Promise((r) => setTimeout(r, 20));
${READY}`,
  );
  writeCurrent(file, onTrial);
  supervise(root, { readyMs: 4_000, trialMs: 1_000 });
  await until(() => starts() === 1, "2.0.0 starts");
  // It gets ready only after that, or its message could come in before a limit that's overdue.
  sleep(4_500);
  writeFileSync(wake, "");
  assert.equal(await whenReady(root, 20_000), "http://localhost:5");
  assert.equal(starts(), 1, "it was stopped for the time asleep");
  sleep(1_500);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(readCurrent(file)?.pending, true, "it was kept for the time asleep");
  await until(() => readCurrent(file)?.pending === false, "2.0.0 is kept");
});

test("an update isn't blamed when the version before it doesn't start either", async (t) => {
  const root = tempRoot(t);
  const { current: file, log } = installPaths(root);
  const mended = path.join(root, "mended");
  const update = path.join(root, "update");
  const unlessMended = `if (!existsSync(${JSON.stringify(mended)})) process.exit(1);`;
  // Once mended it runs, and puts the update in place again when asked.
  addCounted(
    root,
    "1.0.0",
    `${unlessMended}
${READY.replace(":5", ":4")}
while (!existsSync(${JSON.stringify(update)})) await new Promise((r) => setTimeout(r, 20));
writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify(onTrial))});
process.exit(0);`,
  );
  const starts = addCounted(
    root,
    "2.0.0",
    `${unlessMended} if (starts === 4) process.exit(1); ${READY}`,
  );
  writeCurrent(file, onTrial);
  supervise(root, { trialMs: 200 });
  await until(() => {
    const now = readCurrent(file);
    return now?.version === "1.0.0" && now.failed === null;
  }, "1.0.0 is back and 2.0.0 isn't marked");
  writeFileSync(mended, "");
  assert.equal(await whenReady(root, SLOW_START_MS), "http://localhost:4");
  assert.deepEqual(readCurrent(file), current("1.0.0"));
  assert.equal(starts(), 3);
  // The second time it has all its tries again.
  writeFileSync(update, "");
  await until(() => starts() === 5, "2.0.0 gets past a failure");
  await until(() => readCurrent(file)?.pending === false, "2.0.0 is kept");
  assert.equal(readCurrent(file)?.version, "2.0.0");
  assert.equal(readFileSync(log, "utf8").split("Going back to").length - 1, 1);
});

test("an update that isn't to blame loses its mark later when that can't be saved at first", async (t) => {
  const root = tempRoot(t);
  const { current: file, log } = installPaths(root);
  // A folder where the file is written first, standing in for a program that has the file open.
  const inTheWay = `${file}.${process.pid}.tmp`;
  addCounted(
    root,
    "1.0.0",
    `if (starts === 1) mkdirSync(${JSON.stringify(inTheWay)});
if (JSON.parse(readFileSync(${JSON.stringify(file)}, "utf8")).failed) process.exit(1);
${READY}`,
  );
  addVersion(root, "2.0.0", "process.exit(1);");
  writeCurrent(file, onTrial);
  supervise(root);
  const logged = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  await until(() => logged().includes("Couldn't save"), "it can't be saved");
  assert.equal(readCurrent(file)?.failed, "2.0.0");
  rmSync(inTheWay, { recursive: true });
  assert.equal(await whenReady(root, 20_000), "http://localhost:5");
  assert.deepEqual(readCurrent(file), current("1.0.0"));
});

test("when it doesn't start, a restart isn't advised while an update is on trial", (t) => {
  const paths = installPaths(tempRoot(t));
  assert.match(problemPage(paths), /Restart your computer/);
  writeCurrent(paths.current, onTrial);
  assert.match(problemPage(paths), /Leave your computer on and open it again in 5 minutes/);
  assert.doesNotMatch(problemPage(paths), /Restart/);
  writeCurrent(paths.current, { ...current("1.0.0"), failed: "2.0.0" });
  assert.match(problemPage(paths), /Restart your computer/);
});

test("a version file that can't be read for now is read again, and only a missing one ends it", async (t) => {
  const root = tempRoot(t);
  const { current: file, log } = installPaths(root);
  addVersion(root, "1.0.0", answers("http://localhost:6"));
  await assert.rejects(run(root), /missing/);
  // Empty, which reads no better than one another program has open.
  writeFileSync(file, "");
  supervise(root);
  const logged = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  await until(() => logged().includes("Couldn't read"), "it can't be read");
  writeCurrent(file, current("1.0.0"));
  assert.equal(await whenReady(root, 20_000), "http://localhost:6");
});

test(
  "of two supervisors that start beside a leftover socket, only one runs",
  {
    skip: process.platform === "win32" && "Windows leaves no file behind",
  },
  async (t) => {
    const root = tempRoot(t);
    const { current: file, control } = installPaths(root);
    const starts = addCounted(root, "1.0.0", READY);
    writeCurrent(file, current("1.0.0"));
    const killed = `require("net").createServer().listen(${JSON.stringify(control)}, () => process.kill(process.pid, "SIGKILL"))`;
    spawnSync(process.execPath, ["-e", killed]);
    assert.ok(existsSync(control), "no socket was left");
    const controller = new AbortController();
    let running = 2;
    const both = [1, 2].map(() =>
      run(root, { signal: controller.signal, stopMs: 5_000 }).then(() => (running -= 1)),
    );
    try {
      assert.equal(await whenReady(root, 20_000), "http://localhost:5");
      await until(() => running === 1, "the other one gives up");
      // It can still be reached, so stopping stops all there is.
      assert.equal(await stop(root), true);
      await until(() => running === 0, "both have ended");
      assert.equal(starts(), 1);
    } finally {
      controller.abort();
      await Promise.all(both);
    }
  },
);

test("an update whose Node can't run here is undone, not the end of the supervisor", async (t) => {
  const root = tempRoot(t);
  const { current: file, log } = installPaths(root);
  addVersion(root, "1.0.0", answers("http://localhost:6"));
  const broken = path.join(addVersion(root, "2.0.0", ""), nodeName());
  writeFileSync(broken, "not a program");
  chmodSync(broken, 0o755);
  writeCurrent(file, onTrial);
  supervise(root);
  assert.equal(await whenReady(root, 20_000), "http://localhost:6");
  assert.deepEqual(readCurrent(file), { ...current("1.0.0"), failed: "2.0.0" });
  assert.match(readFileSync(log, "utf8"), /Going back to 1\.0\.0/);
});

test(
  "an update is still undone when the file that says so can't be written at first",
  {
    skip: process.platform !== "win32" && "only Windows refuses to replace a file in use",
  },
  async (t) => {
    const root = tempRoot(t);
    const { current: file, log } = installPaths(root);
    addVersion(root, "1.0.0", answers("http://localhost:10"));
    addVersion(root, "2.0.0", "process.exit(1);");
    writeCurrent(file, onTrial);
    // Read-only, which Windows refuses to replace just as it does a file another program has open.
    chmodSync(file, 0o444);
    supervise(root);
    await until(
      () => existsSync(log) && readFileSync(log, "utf8").includes("Couldn't save"),
      "it fails",
    );
    chmodSync(file, 0o666);
    assert.equal(await whenReady(root, 20_000), "http://localhost:10");
    assert.deepEqual(readCurrent(file), { ...current("1.0.0"), failed: "2.0.0" });
  },
);

test("a large log starts a new one, and one that can't be moved stops nothing", async (t) => {
  const root = tempRoot(t);
  const { current: file, log } = installPaths(root);
  addVersion(root, "1.0.0", answers("http://localhost:8"));
  addVersion(root, "2.0.0", answers("http://localhost:9"));
  mkdirSync(path.dirname(log), { recursive: true });
  writeFileSync(log, Buffer.alloc(6 * 1024 * 1024));
  // A folder in its place, standing in for a program that has the log open.
  mkdirSync(path.join(`${log}.1`, "in the way"), { recursive: true });
  writeCurrent(file, onTrial);
  supervise(root);
  assert.equal(await whenReady(root, 20_000), "http://localhost:9");
  assert.equal(readCurrent(file)?.version, "2.0.0");
  await stop(root);
  rmSync(`${log}.1`, { recursive: true });
  supervise(root);
  assert.equal(await whenReady(root, 20_000), "http://localhost:9");
  assert.equal(statSync(`${log}.1`).size >= 6 * 1024 * 1024, true);
  assert.equal(statSync(log).size < 1024, true);
});

test("versions compare by number, not by letter", () => {
  assert.equal(isNewer("0.10.0", "0.9.9"), true);
  assert.equal(isNewer("1.0.0", "1.0.0"), false);
  assert.equal(isNewer("0.9.9", "0.10.0"), false);
});

test("updates are on unless turned off", () => {
  assert.equal(updatesOn({}), true);
  assert.equal(updatesOn({ SWITCHBOARD_UPDATES: "true" }), true);
  assert.equal(updatesOn({ SWITCHBOARD_UPDATES: " False " }), false);
});

const ASSET_URL = `https://github.com/grffn9/model-switchboard/releases/download/v2.0.0/${archiveName()}`;

function releaseOf(sha256: string, url = ASSET_URL) {
  return {
    tag_name: "v2.0.0",
    assets: [{ name: archiveName(), browser_download_url: url, digest: `sha256:${sha256}` }],
  };
}

test("a release is refused without a version, an archive for this computer, a checksum or our own address", () => {
  const good = releaseOf("a".repeat(64));
  assert.deepEqual(parseRelease(good, archiveName()), {
    version: "2.0.0",
    url: ASSET_URL,
    sha256: "a".repeat(64),
  });
  assert.throws(() => parseRelease({ ...good, tag_name: "../2" }, archiveName()), /no x\.y\.z/);
  assert.throws(() => parseRelease(good, "other.tar.gz"), /has no other\.tar\.gz/);
  assert.throws(() => parseRelease(releaseOf("nope"), archiveName()), /no SHA-256/);
  assert.throws(
    () => parseRelease(releaseOf("a".repeat(64), "https://evil.test/x"), archiveName()),
    /somewhere else/,
  );
});

/** Version 1.0.0 installed, and a server with 2.0.0 that gives `sha256` as its checksum. */
function withUpdate(t: TestContext, sha256?: string) {
  // As under a user name that Windows tar can't be given the path of.
  const root = path.join(tempRoot(t), "山田");
  addVersion(root, "1.0.0", "");
  addVersion(root, "0.9.0", "");
  const { current: file } = installPaths(root);
  writeCurrent(file, current("1.0.0"));
  const build = tempRoot(t);
  const packed = path.join(build, ARCHIVE_FOLDER);
  mkdirSync(packed);
  writeFileSync(path.join(packed, "package.json"), JSON.stringify({ version: "2.0.0" }));
  writeFileSync(path.join(packed, nodeName()), "");
  execFileSync("tar", ["-czf", "a.tar.gz", ARCHIVE_FOLDER], { cwd: build });
  const archive = readFileSync(path.join(build, "a.tar.gz"));
  const digest = sha256 ?? createHash("sha256").update(archive).digest("hex");
  const asked: string[] = [];
  const log: string[] = [];
  let restarts = 0;
  let busy = false;
  const updater = new Updater({
    root,
    idle: () => !busy,
    restart: () => (restarts += 1),
    idlePollMs: 10,
    log: (line) => log.push(line),
    fetch: (async (url: string) => {
      asked.push(url);
      return url === ASSET_URL ? new Response(archive) : Response.json(releaseOf(digest));
    }) as typeof fetch,
  });
  return {
    root,
    file,
    updater,
    asked,
    log,
    restarts: () => restarts,
    setBusy: (value: boolean) => (busy = value),
  };
}

test("a newer release is unpacked, then put in place once nothing is running", async (t) => {
  const it = withUpdate(t);
  it.setBusy(true);
  const checking = it.updater.check();
  await until(() => it.log.some((line) => line.includes("once nothing is running")), "it waits");
  assert.equal(it.restarts(), 0);
  assert.equal(readCurrent(it.file)?.version, "1.0.0");
  it.setBusy(false);
  await checking;
  assert.equal(it.restarts(), 1);
  assert.deepEqual(readCurrent(it.file), {
    version: "2.0.0",
    previous: "1.0.0",
    pending: true,
    failed: null,
  });
  const paths = installPaths(it.root);
  assert.equal(existsSync(path.join(paths.versions, "2.0.0", nodeName())), true);
  assert.equal(existsSync(paths.downloads), false);
});

test("a download that doesn't match its checksum changes nothing", async (t) => {
  const it = withUpdate(t, "b".repeat(64));
  await it.updater.check();
  assert.match(it.log.join("\n"), /didn't match its SHA-256/);
  assert.equal(it.restarts(), 0);
  assert.deepEqual(readCurrent(it.file), current("1.0.0"));
  assert.equal(existsSync(path.join(installPaths(it.root).versions, "2.0.0")), false);
});

test("a version that failed here, or isn't newer, is never downloaded", async (t) => {
  const it = withUpdate(t);
  writeCurrent(it.file, { ...current("1.0.0"), failed: "2.0.0" });
  await it.updater.check();
  writeCurrent(it.file, current("2.0.0"));
  await it.updater.check();
  assert.equal(it.asked.includes(ASSET_URL), false);
  assert.equal(it.restarts(), 0);
});

test("an update found while the last one is on trial goes back to the version before both", async (t) => {
  const it = withUpdate(t);
  const trial = { version: "1.0.0", previous: "0.9.0", pending: true, failed: null };
  writeCurrent(it.file, trial);
  await it.updater.check();
  assert.deepEqual(readCurrent(it.file), { ...trial, version: "2.0.0" });
});

test("an update found during a trial that has since passed goes back to the version that passed", async (t) => {
  const it = withUpdate(t);
  const trial = { version: "1.0.0", previous: "0.9.0", pending: true, failed: null };
  writeCurrent(it.file, trial);
  it.setBusy(true);
  const checking = it.updater.check();
  await until(() => it.log.some((line) => line.includes("once nothing is running")), "it waits");
  writeCurrent(it.file, { ...trial, pending: false });
  it.setBusy(false);
  await checking;
  assert.deepEqual(readCurrent(it.file), { ...trial, version: "2.0.0", previous: "1.0.0" });
});

/** Runs a copy of this Node from `file`, which Windows then doesn't replace or remove. */
async function hold(root: string, file: string): Promise<() => Promise<void>> {
  mkdirSync(path.dirname(file), { recursive: true });
  if (!existsSync(file)) copyFileSync(process.execPath, file);
  const child = spawn(file, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(child, "spawn");
  const end = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
    await once(child, "exit");
  };
  const others = stops.get(root);
  stops.set(root, async () => {
    await end();
    await others?.();
  });
  return end;
}

test("a version that can't be fully removed yet isn't left in part under its own name", async (t) => {
  const it = withUpdate(t);
  const paths = installPaths(it.root);
  const folder = path.join(paths.versions, "2.0.0");
  // It was undone without being to blame, and something it started still runs its Node.
  const end = await hold(path.dirname(it.root), path.join(folder, nodeName()));
  writeFileSync(path.join(folder, "config"), "");
  it.updater.start();
  it.updater.stop();
  assert.equal(
    existsSync(folder) && !existsSync(path.join(folder, "config")),
    false,
    "the next check would start what is left of it",
  );
  await end();
  // A later start removes what was left. Windows can need a moment to let go of it.
  await until(() => {
    it.updater.start();
    it.updater.stop();
    return readdirSync(paths.versions).join() === "1.0.0";
  }, "the rest is removed");
});

test("starting removes versions that are neither running nor the one to go back to", (t) => {
  const it = withUpdate(t);
  it.updater.start();
  it.updater.stop();
  const { versions } = installPaths(it.root);
  assert.equal(existsSync(path.join(versions, "1.0.0")), true);
  assert.equal(existsSync(path.join(versions, "0.9.0")), false);
});

/** Fills a folder with what an unpacked version 1.2.3 has, as far as installing it goes. */
function unpacked(source: string): string {
  mkdirSync(path.join(source, "src", "installed"), { recursive: true });
  writeFileSync(path.join(source, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(path.join(source, nodeName()), "node");
  writeFileSync(path.join(source, "src", "installed", "supervisor.ts"), "// new");
  return source;
}

test("installing again replaces the app and leaves your files alone", (t) => {
  const root = tempRoot(t);
  const source = unpacked(tempRoot(t));
  const paths = installPaths(root);
  assert.equal(placeFiles(root, source), "1.2.3");
  writeFileSync(path.join(paths.user, ".env"), "KEY=mine");
  writeFileSync(path.join(paths.versions, "1.2.3", "left-over"), "");
  const before = statSync(paths.node, { bigint: true }).ino;
  placeFiles(root, source);
  // A new file, not the old one written over, which macOS can refuse to run.
  assert.notEqual(statSync(paths.node, { bigint: true }).ino, before);
  assert.equal(readFileSync(path.join(paths.user, ".env"), "utf8"), "KEY=mine");
  assert.equal(existsSync(path.join(paths.versions, "1.2.3", "left-over")), false);
  assert.equal(readFileSync(paths.supervisor, "utf8"), "// new");
  assert.deepEqual(readCurrent(paths.current), current("1.2.3"));
});

test("a copy that fails leaves no part of the new version behind", (t) => {
  const { root, source, versions, kept } = installedBefore(t);
  const copy = fs.cpSync;
  t.mock.method(fs, "cpSync", (...args: Parameters<typeof copy>) => {
    copy(...args);
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => placeFiles(root, source), { code: "ENOSPC" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(versions), ["1.2.3"]);
  assert.equal(kept(), true);
});

const windowsLocks = {
  skip: process.platform !== "win32" && "only Windows lets a program keep a file to itself",
};

test("a supervisor that can't be copied leaves the old one in place", (t) => {
  const { root, source } = installedBefore(t);
  const { supervisor } = installPaths(root);
  writeFileSync(supervisor, "// old");
  const copy = fs.copyFileSync;
  t.mock.method(fs, "copyFileSync", (...args: Parameters<typeof copy>) => {
    const [from, to] = args;
    if (path.basename(String(from)) !== "supervisor.ts") return copy(...args);
    // As on a full disk: what was there is gone, and only a part of the new file was written.
    writeFileSync(to, "// n");
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => placeFiles(root, source), { code: "ENOSPC" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(supervisor, "utf8"), "// old");
  assert.equal(existsSync(`${supervisor}.new`), false);

  assert.equal(placeFiles(root, source), "1.2.3");
  assert.equal(readFileSync(supervisor, "utf8"), "// new");
});

test("installing waits out a short lock on the supervisor it puts in place", windowsLocks, (t) => {
  const { root, source } = installedBefore(t);
  const { supervisor } = installPaths(root);
  writeFileSync(supervisor, "// old");
  const locked = new Map([["supervisor.mts.new", 3]]);
  assert.equal(placeLocked(t, root, source, locked), "1.2.3");
  assert.deepEqual([...locked.values()], [0]);
  assert.equal(readFileSync(supervisor, "utf8"), "// new");
});

test("a lock on the supervisor that doesn't clear leaves the old one", windowsLocks, (t) => {
  const { root, source } = installedBefore(t);
  const { supervisor } = installPaths(root);
  writeFileSync(supervisor, "// old");
  // libuv's UV_FS_O_EXLOCK: no other program can open, rename or delete the file.
  const lock = openSync(supervisor, constants.O_RDONLY | 0x10000000);
  try {
    assert.throws(() => placeFiles(root, source), { syscall: "rename" });
  } finally {
    closeSync(lock);
  }
  assert.equal(readFileSync(supervisor, "utf8"), "// old");
  assert.equal(existsSync(`${supervisor}.new`), false);
});

test("installing again works while something still runs the Node it replaces", async (t) => {
  const root = tempRoot(t);
  const source = unpacked(tempRoot(t));
  const paths = installPaths(root);
  // As a click in the Start menu does for up to 2 minutes when the dashboard doesn't start.
  await hold(root, paths.node);
  assert.equal(placeFiles(root, source), "1.2.3");
  assert.equal(readFileSync(paths.node, "utf8"), "node");
  assert.deepEqual(readCurrent(paths.current), current("1.2.3"));
});

test(
  "a reinstall that can't replace the Node leaves the version there was in place",
  {
    skip: process.platform !== "win32" && "only Windows holds on to a program in use",
  },
  async (t) => {
    const root = tempRoot(t);
    const source = unpacked(tempRoot(t));
    const paths = installPaths(root);
    writeCurrent(paths.current, current("1.0.0"));
    await hold(root, paths.node);
    await hold(root, `${paths.node}.old`);
    assert.throws(() => placeFiles(root, source), /EPERM|EBUSY|EACCES/);
    assert.equal(statSync(paths.node).size, statSync(process.execPath).size);
    assert.equal(existsSync(`${paths.node}.new`), false);
    assert.deepEqual(readCurrent(paths.current), current("1.0.0"));
  },
);

/** Installs while renames fail as they do for a locked file, as often as `failures` says. */
function placeLocked(t: TestContext, root: string, source: string, failures: Map<string, number>) {
  const real = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    const left = failures.get(path.basename(from)) ?? 0;
    if (left > 0) {
      failures.set(path.basename(from), left - 1);
      throw Object.assign(new Error(`EBUSY: rename '${from}'`), { code: "EBUSY" });
    }
    real(from, to);
  });
  syncBuiltinESMExports();
  try {
    return placeFiles(root, source);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test("installing waits out a short lock on the Node it puts in place", windowsLocks, (t) => {
  const root = tempRoot(t);
  const source = unpacked(tempRoot(t));
  const { node } = installPaths(root);
  const name = path.basename(node);
  // The first install has no Node to move aside.
  assert.equal(placeLocked(t, root, source, new Map([[`${name}.new`, 3]])), "1.2.3");
  assert.equal(readFileSync(node, "utf8"), "node");

  writeFileSync(node, "old node");
  const locked = new Map([
    [`${name}.new`, 3],
    [name, 2],
  ]);
  assert.equal(placeLocked(t, root, source, locked), "1.2.3");
  assert.equal(readFileSync(node, "utf8"), "node");
  assert.deepEqual([...locked.values()], [0, 0]);
});

test("a lock on the Node that doesn't clear leaves the old one in place", windowsLocks, (t) => {
  const root = tempRoot(t);
  const source = unpacked(tempRoot(t));
  const { node } = installPaths(root);
  writeFileSync(node, "old node");
  // libuv's UV_FS_O_EXLOCK: no other program can open, rename or delete the file.
  for (const file of [node, `${node}.new`]) {
    // The new Node is only there once it's copied, so its lock starts then.
    let lock: number | undefined;
    const chmod = fs.chmodSync;
    const take = () => (lock ??= openSync(file, constants.O_RDONLY | 0x10000000));
    if (file === node) take();
    t.mock.method(fs, "chmodSync", (...args: Parameters<typeof chmod>) => {
      chmod(...args);
      take();
    });
    syncBuiltinESMExports();
    try {
      // The rename's own error, not one from cleaning up after it.
      assert.throws(() => placeFiles(root, source), { code: "EBUSY", syscall: "rename" });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (lock !== undefined) closeSync(lock);
    }
    assert.equal(readFileSync(node, "utf8"), "old node");
  }

  // Putting the old Node back can meet a short lock too.
  const locked = new Map([
    [`${path.basename(node)}.new`, Infinity],
    [`${path.basename(node)}.old`, 2],
  ]);
  assert.throws(() => placeLocked(t, root, source, locked), /EBUSY: rename '.*\.new'/);
  assert.equal(readFileSync(node, "utf8"), "old node");
  assert.equal(existsSync(`${node}.new`), false);
});

/**
 * Opens the Node in a version folder as soon as something renames that folder, so that Windows
 * refuses, and calls `onTry` at each try. Returns what gives the file back and ends the watching.
 */
function lockVersion(t: TestContext, folder: string, onTry: (tries: number) => void = () => {}) {
  const real = fs.renameSync;
  let lock: number | undefined;
  let tries = 0;
  const release = () => {
    if (lock !== undefined) closeSync(lock);
    lock = undefined;
  };
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (path.basename(from) === folder) {
      tries += 1;
      // libuv's UV_FS_O_EXLOCK, as above, so removing the folder fails as well.
      if (tries === 1)
        lock = openSync(path.join(from, nodeName()), constants.O_RDONLY | 0x10000000);
      onTry(tries);
    }
    real(from, to);
  });
  syncBuiltinESMExports();
  return {
    tries: () => tries,
    release,
    end: () => {
      release();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    },
  };
}

test("installing waits out a short lock in the version it puts in place", windowsLocks, (t) => {
  const root = tempRoot(t);
  const source = unpacked(tempRoot(t));
  placeFiles(root, source);
  const lock = lockVersion(t, "1.2.3.partial", (tries) => {
    if (tries === 4) lock.release();
  });
  try {
    assert.equal(placeFiles(root, source), "1.2.3");
  } finally {
    lock.end();
  }
  assert.equal(lock.tries(), 4);
  const { versions } = installPaths(root);
  assert.deepEqual(readdirSync(versions), ["1.2.3"]);
  assert.equal(readFileSync(path.join(versions, "1.2.3", nodeName()), "utf8"), "node");
});

test("a lock in the version being installed that doesn't clear is reported", windowsLocks, (t) => {
  const root = tempRoot(t);
  const source = unpacked(tempRoot(t));
  const lock = lockVersion(t, "1.2.3.partial");
  try {
    assert.throws(() => placeFiles(root, source), { code: "EPERM", syscall: "rename" });
  } finally {
    lock.end();
  }
  assert.ok(lock.tries() > 1);
  assert.equal(existsSync(installPaths(root).current), false);
  // Once it's free, installing again works.
  assert.equal(placeFiles(root, source), "1.2.3");
});

/** Installs version 1.2.3 with a file of its own, to tell it from the one installed over it. */
function installedBefore(t: TestContext) {
  const root = tempRoot(t);
  const source = unpacked(tempRoot(t));
  placeFiles(root, source);
  const { versions } = installPaths(root);
  writeFileSync(path.join(versions, "1.2.3", "old"), "");
  const kept = () => existsSync(path.join(versions, "1.2.3", "old"));
  return { root, source, versions, kept };
}

test("installing again keeps the old version when the new one can't take its place", (t) => {
  const { root, source, versions, kept } = installedBefore(t);
  const locked = new Map([["1.2.3.partial", Infinity]]);
  assert.throws(() => placeLocked(t, root, source, locked), /EBUSY: rename '.*\.partial'/);
  assert.equal(kept(), true);
  assert.equal(existsSync(path.join(versions, "1.2.3", nodeName())), true);
  assert.equal(existsSync(path.join(versions, "1.2.3.old")), false);

  assert.equal(placeFiles(root, source), "1.2.3");
  assert.equal(kept(), false);
  assert.deepEqual(readdirSync(versions), ["1.2.3"]);
});

test("a real lock on the new version leaves the old one in place", windowsLocks, (t) => {
  const { root, source, kept } = installedBefore(t);
  const lock = lockVersion(t, "1.2.3.partial");
  try {
    assert.throws(() => placeFiles(root, source), { code: "EPERM", syscall: "rename" });
  } finally {
    lock.end();
  }
  assert.ok(lock.tries() > 1);
  assert.equal(kept(), true);
});

test("putting the old version back waits out a short lock", windowsLocks, (t) => {
  const { root, source, kept } = installedBefore(t);
  const locked = new Map([
    ["1.2.3.partial", Infinity],
    ["1.2.3.old", 2],
  ]);
  assert.throws(() => placeLocked(t, root, source, locked), /EBUSY: rename '.*\.partial'/);
  assert.equal(kept(), true);
});

test("when the old version can't be put back either, the first error is the one reported", (t) => {
  const { root, source, versions } = installedBefore(t);
  const locked = new Map([
    ["1.2.3.partial", Infinity],
    ["1.2.3.old", Infinity],
  ]);
  assert.throws(() => placeLocked(t, root, source, locked), /EBUSY: rename '.*\.partial'/);
  assert.equal(existsSync(path.join(versions, "1.2.3.old", "old")), true);

  assert.equal(placeFiles(root, source), "1.2.3");
  assert.deepEqual(readdirSync(versions), ["1.2.3"]);
});

test("an old version that can't be removed yet doesn't fail the install", windowsLocks, (t) => {
  const { root, source, versions, kept } = installedBefore(t);
  const real = fs.renameSync;
  let lock: number | undefined;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    real(from, to);
    // libuv's UV_FS_O_EXLOCK, as above, taken once the old version is out of the way.
    if (path.basename(to) === "1.2.3.old") {
      lock = openSync(path.join(to, nodeName()), constants.O_RDONLY | 0x10000000);
    }
  });
  syncBuiltinESMExports();
  try {
    assert.equal(placeFiles(root, source), "1.2.3");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (lock !== undefined) closeSync(lock);
  }
  assert.notEqual(lock, undefined);
  assert.equal(kept(), false);

  // The next install removes what was left of it.
  placeFiles(root, source);
  assert.deepEqual(readdirSync(versions), ["1.2.3"]);
});

test(
  "an update waits out a short lock while the dashboard keeps running",
  windowsLocks,
  async (t) => {
    const it = withUpdate(t);
    // The timer that gives the file back only runs if the wait lets it.
    const lock = lockVersion(t, ARCHIVE_FOLDER, (tries) => {
      if (tries === 1) setTimeout(() => lock.release(), 100);
    });
    try {
      await it.updater.check();
    } finally {
      lock.end();
    }
    assert.ok(lock.tries() > 1);
    assert.equal(it.restarts(), 1, it.log.join("\n"));
    assert.equal(readCurrent(it.file)?.version, "2.0.0");
    const paths = installPaths(it.root);
    assert.equal(existsSync(path.join(paths.versions, "2.0.0", nodeName())), true);
    assert.equal(existsSync(paths.downloads), false);
  },
);

test(
  "a lock in an update that doesn't clear is logged, and the next check works",
  windowsLocks,
  async (t) => {
    const it = withUpdate(t);
    const lock = lockVersion(t, ARCHIVE_FOLDER);
    try {
      await it.updater.check();
    } finally {
      lock.end();
    }
    assert.ok(lock.tries() > 1);
    // The rename's own error, not one from cleaning up after it.
    assert.match(it.log.join("\n"), /Couldn't update: EPERM: .*, rename /);
    assert.equal(it.restarts(), 0);
    assert.deepEqual(readCurrent(it.file), current("1.0.0"));
    assert.equal(existsSync(path.join(installPaths(it.root).versions, "2.0.0")), false);
    await it.updater.check();
    assert.equal(it.restarts(), 1, it.log.join("\n"));
  },
);

test("an update waiting for a lock ends when the dashboard stops", windowsLocks, async (t) => {
  const it = withUpdate(t);
  const lock = lockVersion(t, ARCHIVE_FOLDER, (tries) => {
    if (tries === 2) it.updater.stop();
  });
  try {
    await it.updater.check();
  } finally {
    lock.end();
  }
  assert.equal(lock.tries(), 2);
  assert.equal(it.restarts(), 0);
  assert.deepEqual(it.log, []);
});

/** Version 1.0.0 in `root`, and a 2.0.0 to install that has no Node, so placing it fails. */
function failingReinstall(t: TestContext) {
  const root = tempRoot(t);
  addVersion(root, "1.0.0", answers("http://localhost:6"));
  writeCurrent(installPaths(root).current, current("1.0.0"));
  const source = tempRoot(t);
  writeFileSync(path.join(source, "package.json"), JSON.stringify({ version: "2.0.0" }));
  const starts: string[] = [];
  const start = (at: string) => {
    starts.push(at);
    supervise(at);
  };
  // No entries, which would be this computer's real ones on macOS and Linux.
  return { root, starts, options: { source, entries: [], start } };
}

test("a reinstall that fails starts the version that was running again", async (t) => {
  const { root, starts, options } = failingReinstall(t);
  const before = supervise(root);
  assert.equal(await whenReady(root, SLOW_START_MS), "http://localhost:6");
  await assert.rejects(install(root, options), { code: "ENOENT", syscall: "copyfile" });
  await before;
  assert.deepEqual(starts, [root]);
  assert.equal(await whenReady(root, SLOW_START_MS), "http://localhost:6");
  assert.equal(readCurrent(installPaths(root).current)?.version, "1.0.0");
});

test("a reinstall that fails reports why, also when the old version can't be started", async (t) => {
  const { root, options } = failingReinstall(t);
  supervise(root);
  assert.equal(await whenReady(root, SLOW_START_MS), "http://localhost:6");
  let tried = false;
  const start = () => {
    tried = true;
    throw new Error("can't start");
  };
  await assert.rejects(install(root, { ...options, start }), { code: "ENOENT" });
  assert.equal(tried, true);
});

test("a reinstall that fails after its files are placed starts what is there again", async (t) => {
  const { root, starts, options } = failingReinstall(t);
  const done = supervise(root);
  assert.equal(await whenReady(root, SLOW_START_MS), "http://localhost:6");
  const source = unpacked(tempRoot(t));
  // A folder can't be made inside a file.
  const entries = [{ file: path.join(source, "package.json", "entry"), content: "" }];
  const start = (at: string) => void starts.push(at);
  await assert.rejects(install(root, { ...options, source, entries, start }), { syscall: "mkdir" });
  await done;
  assert.deepEqual(starts, [root]);
  assert.equal(readCurrent(installPaths(root).current)?.version, "1.2.3");
});

test("a reinstall that fails with --no-open leaves the start to Windows Setup", async (t) => {
  const { root, starts, options } = failingReinstall(t);
  supervise(root);
  assert.equal(await whenReady(root, SLOW_START_MS), "http://localhost:6");
  await assert.rejects(install(root, { ...options, open: false }), { code: "ENOENT" });
  assert.deepEqual(starts, []);
});

test("a reinstall that fails doesn't start a version that wasn't running", async (t) => {
  const { root, starts, options } = failingReinstall(t);
  await assert.rejects(install(root, options), { code: "ENOENT" });
  assert.deepEqual(starts, []);
});

test("what Setup unpacked in place stays there, also through a link to another drive", (t) => {
  const real = tempRoot(t);
  const root = path.join(tempRoot(t), "AppData");
  symlinkSync(real, root, "junction");
  const folder = unpacked(path.join(real, "versions", "1.2.3"));
  const before = statSync(folder, { bigint: true }).ino;
  assert.equal(placeFiles(root, folder), "1.2.3");
  // Windows can't remove it, since the Node running this is in it.
  assert.equal(statSync(folder, { bigint: true }).ino, before);
  assert.deepEqual(readCurrent(installPaths(root).current), current("1.2.3"));
});

/** An entry's text. */
const text = (entry?: { content: unknown }) => String(entry?.content ?? "");

test("each system installs for one user and starts it at login", () => {
  assert.equal(
    defaultRoot("win32", { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "C:\\Users\\a"),
    "C:\\Users\\a\\AppData\\Local\\ModelSwitchboard",
  );
  assert.equal(
    defaultRoot("darwin", {}, "/Users/a"),
    "/Users/a/Library/Application Support/ModelSwitchboard",
  );
  assert.equal(defaultRoot("linux", {}, "/home/a"), "/home/a/.local/share/model-switchboard");

  const mac = systemEntries("/Users/a/R & D", "darwin", {}, "/Users/a");
  const agent = mac.find((entry) => entry.file.includes("LaunchAgents"));
  assert.match(text(agent), /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(text(agent), /<string>\/Users\/a\/R &amp; D\/.*supervisor\.mts<\/string>/);

  const linux = systemEntries("/home/a/it's $1 100%", "linux", {}, "/home/a");
  const autostart = linux.find((entry) => entry.file.includes("autostart"));
  assert.equal(autostart?.file, "/home/a/.config/autostart/model-switchboard.desktop");
  // A desktop entry escapes $ for its quotes, then the backslash for the file, and doubles %.
  assert.match(text(autostart), /^Exec="\/home\/a\/it's \\\\\$1 100%%\//m);
  const uninstall = linux.find((entry) => entry.file.endsWith("/uninstall"));
  assert.match(text(uninstall), /it'\\''s \$1/);
});

test(
  "the uninstall script runs a whole version, and says so when there is none",
  { skip: process.platform === "win32" && "Windows uninstalls from Settings" },
  (t) => {
    const root = path.join(tempRoot(t), "it's $1 100%");
    const { node, versions } = installPaths(root);
    // Each says where it is and what it was asked, and removes nothing.
    for (const name of ["0.9.0.old", "1.0.0.partial", "1.0.0"]) {
      const folder = path.join(versions, name, "src", "installed");
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        path.join(folder, "install.ts"),
        "console.log(JSON.stringify(process.argv.slice(1)));",
      );
    }
    symlinkSync(process.execPath, node);
    const script = systemEntries(root).find((entry) => entry.file === path.join(root, "uninstall"));
    assert.ok(script);
    writeFileSync(script.file, text(script), { mode: 0o755 });
    const uninstall = () => spawnSync(script.file, { encoding: "utf8", timeout: SLOW_START_MS });

    const whole = uninstall();
    assert.equal(whole.status, 0, whole.stderr);
    assert.deepEqual(JSON.parse(whole.stdout), [
      path.join(versions, "1.0.0", "src", "installed", "install.ts"),
      "uninstall",
      "--root",
      root,
    ]);

    const refused = () => {
      const { status, stdout, stderr } = uninstall();
      assert.equal(status, 1);
      assert.equal(stdout, "");
      assert.match(stderr, /^No complete version of Model Switchboard/);
      assert.ok(stderr.includes(versions), stderr);
    };
    rmSync(path.join(versions, "1.0.0"), { recursive: true });
    refused();
    for (const name of readdirSync(versions))
      rmSync(path.join(versions, name), { recursive: true });
    refused();
  },
);

test("an installed copy uses the PATH a new terminal gets, then its own Node last", async () => {
  const posix = await userPath({
    platform: "linux",
    env: { PATH: "/usr/bin:/bin" },
    home: "/home/a",
    shell: "/bin/zsh",
    nodeDir: "/app",
    ask: async (command, args) => {
      assert.equal(command, "/bin/zsh");
      const mark = /'%s%s%s' (\w+) "\$PATH"/.exec(args[1] ?? "")?.[1];
      return `welcome!\n${mark}/home/a/.npm/bin:/usr/bin${mark}`;
    },
  });
  assert.equal(
    posix,
    "/home/a/.npm/bin:/usr/bin:/bin:/home/a/.local/bin:/opt/homebrew/bin:/usr/local/bin:/app",
  );
  const windows = await userPath({
    platform: "win32",
    env: { Path: "C:\\Windows" },
    home: "C:\\Users\\José",
    nodeDir: "C:\\app",
    ask: async () => `${Buffer.from("C:\\Windows;C:\\Users\\José\\npm;").toString("base64")}\r\n`,
  });
  assert.equal(windows, "C:\\Windows;C:\\Users\\José\\npm;C:\\Users\\José\\.local\\bin;C:\\app");
});

test("a shell that doesn't answer leaves the PATH it started with", async () => {
  const found = await userPath({
    platform: "darwin",
    env: { PATH: "/usr/bin" },
    home: "/Users/a",
    shell: "/bin/zsh",
    nodeDir: "/app",
    ask: async () => null,
  });
  assert.match(found, /^\/usr\/bin:\/Users\/a\/\.local\/bin:/);
});

test(
  "a real shell gives its PATH, without your keys and whatever its startup files do",
  {
    skip: process.platform === "win32" && "Windows asks PowerShell instead",
  },
  async (t) => {
    const home = tempRoot(t);
    // It says something, asks for something, and looks for a key.
    writeFileSync(
      path.join(home, ".bash_profile"),
      `echo "Welcome back"
read -p "Start tmux? " answer
export PATH="/opt/my tools/bin:/key-${"$"}{ANTHROPIC_API_KEY:-none}:$PATH"
`,
    );
    const found = await userPath({
      platform: "linux",
      env: { ...process.env, HOME: home, ANTHROPIC_API_KEY: "secret" },
      home,
      shell: "/bin/bash",
      nodeDir: "/app",
    });
    assert.deepEqual(found.split(":").slice(0, 2), ["/opt/my tools/bin", "/key-none"]);
    assert.doesNotMatch(found, /SWITCHBOARD_PATH|Welcome/);
  },
);

test("lookups of the PATH that overlap share one shell, and a later one starts another", async () => {
  const env: Record<string, string | undefined> = {};
  const answers: ((found: string) => void)[] = [];
  const refresh = pathRefresher(env, () => new Promise<string>((resolve) => answers.push(resolve)));
  const both = Promise.all([refresh(), refresh()]);
  assert.equal(answers.length, 1);
  answers[0]?.("/first");
  await both;
  assert.equal(env.PATH, "/first");
  const later = refresh();
  answers[1]?.("/second");
  await later;
  assert.equal(env.PATH, "/second");
});

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

for (const how of ["a session", "POST /api/run"]) {
  test(`stopping the dashboard ends an agent started by ${how} before it says it has stopped`, async (t) => {
    const root = tempRoot(t);
    const paths = installPaths(root);
    const folder = path.join(root, "project");
    mkdirSync(folder);
    mkdirSync(paths.user);
    // An agent behind the kind of script npm installs a CLI as. One works without a word. The other
    // says what it does all the while, also as it's being ended. Its steps have no id, since each
    // id is only passed on once.
    const step = { type: "command_execution", command: "x" };
    const says = `console.log(${JSON.stringify(JSON.stringify({ type: "item.started", item: step }))})`;
    const pidFile = path.join(folder, "agent.pid");
    const agent = path.join(root, "agent.mjs");
    writeFileSync(
      agent,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdout.on("error", () => {});
setInterval(() => ${how === "a session" ? "{}" : says}, 20);`,
    );
    const cli = path.join(root, process.platform === "win32" ? "agent.cmd" : "agent.sh");
    writeFileSync(
      cli,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${agent}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${agent}" "$@"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(paths.user, "test.yaml"),
      `workspaces: { roots: [${JSON.stringify(root)}] }
accounts:
  codex: { label: Codex, kind: subscription }
backends:
  - { id: agent, account: codex, adapter: codex, model: m, command: ${JSON.stringify(cli)}, trust: high, skills: { chat: 8, code: 8 } }
`,
    );
    const port = await freePort();
    writeFileSync(
      path.join(paths.user, ".env"),
      `SWITCHBOARD_PORT=${port}\nSWITCHBOARD_CONFIG=test.yaml\nSWITCHBOARD_UPDATES=false\n`,
    );
    // The app in this checkout, as the version installed.
    const main = pathToFileURL(path.join(import.meta.dirname, "..", "src", "main.ts"));
    addVersion(root, "1.0.0", `await import(${JSON.stringify(main.href)});`);
    writeCurrent(paths.current, current("1.0.0"));
    supervise(root);
    const url = await whenReady(root, SLOW_START_MS);
    const log = readFileSync(paths.log, "utf8") || "(empty)";
    assert.equal(url, `http://localhost:${port}`, `The dashboard didn't start. Its log:\n${log}`);

    const post = async (at: string, body: unknown) => {
      const response = await fetch(`${url}${at}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const answer = (await response.json()) as { id: string };
      assert.ok(response.ok, JSON.stringify(answer));
      return answer;
    };
    /** What the run said, once it has ended. It has to go on until the dashboard is stopped. */
    let ended: string | null = null;
    if (how === "a session") {
      const { id } = await post("/api/sessions", { folder });
      await post(`/api/sessions/${id}/messages`, { text: "Work on this" });
    } else {
      // It streams for as long as the agent works, so stopping the dashboard cuts it off.
      let said = "";
      const follow = async () => {
        const response = await fetch(`${url}/api/run`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messages: [{ role: "user", content: "Work on this" }], folder }),
        });
        const decoder = new TextDecoder();
        for await (const chunk of response.body ?? []) {
          said = (said + decoder.decode(chunk, { stream: true })).slice(-2_000);
        }
      };
      void follow().then(
        () => (ended = said || "(nothing)"),
        (error: Error) => (ended = `${said}\n${error.message}: ${String(error.cause)}`),
      );
    }
    const works = () => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "";
    // A run that fails never starts the agent, so it says why now rather than after the limit.
    await until(() => works() || ended !== null, "it works");
    assert.ok(works(), `The run ended before its agent worked. It said:\n${ended}`);
    const pid = Number(readFileSync(pidFile, "utf8"));
    // If it's still there, it goes before its folder does.
    const others = stops.get(root);
    stops.set(root, async () => {
      await others?.();
      if (!runs(pid)) return;
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]);
      else process.kill(pid, "SIGKILL");
    });
    assert.equal(runs(pid), true);
    assert.equal(await stop(root), true);
    assert.equal(runs(pid), false, "the agent still runs");
  });
}
