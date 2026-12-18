import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { defaultRoot, placeFiles, systemEntries } from "../src/installed/install.ts";
import { takeInstallRoot } from "../src/installed/root.ts";
import {
  installPaths,
  nodeName,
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
    readyMs: 20_000,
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

async function until(check: () => boolean, what: string): Promise<void> {
  const limit = Date.now() + 20_000;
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
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync("starts", "x");
const starts = readFileSync("starts", "utf8").length;
${script}`,
  );
  const file = path.join(folder, "starts");
  return () => (existsSync(file) ? readFileSync(file, "utf8").length : 0);
}

const READY = `process.on("message", () => process.exit(0));
process.send({ ready: "http://localhost:5" });`;

for (const [how, script, readyMs, tries] of [
  ["ends before it's ready", "process.exit(1);", 20_000, 3],
  // Being stopped at the limit counts twice, since each try takes that long.
  ["never gets ready", "setInterval(() => {}, 1000);", 1_000, 2],
  [
    "keeps ending soon after it's ready",
    `${READY} setTimeout(() => process.exit(1), 50);`,
    20_000,
    3,
  ],
] as const) {
  test(`an update that ${how} is undone after ${tries} tries, and not tried again`, async (t) => {
    const root = tempRoot(t);
    const { current: file } = installPaths(root);
    addVersion(root, "1.0.0", answers("http://localhost:4"));
    const starts = addCounted(root, "2.0.0", script);
    writeCurrent(file, onTrial);
    supervise(root, { readyMs });
    await until(() => readCurrent(file)?.version === "1.0.0", "1.0.0 is back");
    assert.equal(await whenReady(root, 20_000), "http://localhost:4");
    assert.deepEqual(readCurrent(file), { ...current("1.0.0"), failed: "2.0.0" });
    assert.equal(starts(), tries);
  });
}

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
  assert.ok(starts() > 3, "it went on trying meanwhile");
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
  writeFileSync(wake, "");
  sleep(4_500);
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
  assert.equal(await whenReady(root, 20_000), "http://localhost:4");
  assert.deepEqual(readCurrent(file), current("1.0.0"));
  assert.equal(starts(), 3);
  // The second time it has all its tries again.
  writeFileSync(update, "");
  await until(() => starts() === 5, "2.0.0 gets past a failure");
  await until(() => readCurrent(file)?.pending === false, "2.0.0 is kept");
  assert.equal(readCurrent(file)?.version, "2.0.0");
  assert.equal(readFileSync(log, "utf8").split("Going back to").length - 1, 1);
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

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("stopping the dashboard ends a working agent before it says it has stopped", async (t) => {
  const root = tempRoot(t);
  const paths = installPaths(root);
  const folder = path.join(root, "project");
  mkdirSync(folder);
  mkdirSync(paths.user);
  // An agent that works without a word, behind the kind of script npm installs a CLI as.
  const pidFile = path.join(folder, "agent.pid");
  const agent = path.join(root, "agent.mjs");
  writeFileSync(
    agent,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);`,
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
  const url = await whenReady(root, 20_000);
  assert.equal(url, `http://localhost:${port}`, readFileSync(paths.log, "utf8"));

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
  const { id } = await post("/api/sessions", { folder });
  await post(`/api/sessions/${id}/messages`, { text: "Work on this" });
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", "it works");
  const pid = Number(readFileSync(pidFile, "utf8"));
  t.after(() => {
    if (!runs(pid)) return;
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]);
    else process.kill(pid, "SIGKILL");
  });
  assert.equal(runs(pid), true);
  assert.equal(await stop(root), true);
  assert.equal(runs(pid), false, "the agent still runs");
});test("an update whose Node can't run here is undone, not the end of the supervisor", async (t) => {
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

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("stopping the dashboard ends a working agent before it says it has stopped", async (t) => {
  const root = tempRoot(t);
  const paths = installPaths(root);
  const folder = path.join(root, "project");
  mkdirSync(folder);
  mkdirSync(paths.user);
  // An agent that works without a word, behind the kind of script npm installs a CLI as.
  const pidFile = path.join(folder, "agent.pid");
  const agent = path.join(root, "agent.mjs");
  writeFileSync(
    agent,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);`,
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
  const url = await whenReady(root, 20_000);
  assert.equal(url, `http://localhost:${port}`, readFileSync(paths.log, "utf8"));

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
  const { id } = await post("/api/sessions", { folder });
  await post(`/api/sessions/${id}/messages`, { text: "Work on this" });
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", "it works");
  const pid = Number(readFileSync(pidFile, "utf8"));
  t.after(() => {
    if (!runs(pid)) return;
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]);
    else process.kill(pid, "SIGKILL");
  });
  assert.equal(runs(pid), true);
  assert.equal(await stop(root), true);
  assert.equal(runs(pid), false, "the agent still runs");
});
