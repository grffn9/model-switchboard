import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { defaultRoot, placeFiles, systemEntries } from "../src/installed/install.ts";
import { takeInstallRoot } from "../src/installed/root.ts";
import {
  installPaths,
  nodeName,
  readCurrent,
  run,
  stop,
  UPDATE_EXIT,
  whenReady,
  writeCurrent,
} from "../src/installed/supervisor.ts";
import {
  ARCHIVE_FOLDER,
  archiveName,
  isNewer,
  parseRelease,
  Updater,
  updatesOn,
} from "../src/installed/update.ts";
import { userPath } from "../src/installed/user-path.ts";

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
function supervise(root: string, readyMs = 20_000) {
  const controller = new AbortController();
  const done = run(root, { signal: controller.signal, retryMs: 20, readyMs, stopMs: 5_000 });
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
process.exit(${UPDATE_EXIT});
`;

test("an update is started in place of the old version, and kept once it's ready", async (t) => {
  const root = tempRoot(t);
  const { current: file } = installPaths(root);
  addVersion(root, "1.0.0", updatesTo2(root));
  addVersion(root, "2.0.0", answers("http://localhost:3"));
  writeCurrent(file, current("1.0.0"));
  supervise(root);
  await until(
    () => readCurrent(file)?.pending === false && readCurrent(file)?.version === "2.0.0",
    "2.0.0 runs",
  );
  assert.equal(await whenReady(root, 20_000), "http://localhost:3");
  assert.deepEqual(readCurrent(file), {
    version: "2.0.0",
    previous: "1.0.0",
    pending: false,
    failed: null,
  });
});

for (const [how, script, readyMs] of [
  ["ends before it's ready", "process.exit(1);", 20_000],
  ["never gets ready", "setInterval(() => {}, 1000);", 500],
] as const) {
  test(`an update that ${how} is undone and not tried again`, async (t) => {
    const root = tempRoot(t);
    const { current: file } = installPaths(root);
    addVersion(root, "1.0.0", answers("http://localhost:4"));
    addVersion(root, "2.0.0", script);
    writeCurrent(file, { version: "2.0.0", previous: "1.0.0", pending: true, failed: null });
    supervise(root, readyMs);
    assert.equal(await whenReady(root, 20_000), "http://localhost:4");
    assert.deepEqual(readCurrent(file), { ...current("1.0.0"), failed: "2.0.0" });
  });
}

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
  const root = tempRoot(t);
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

test("starting removes versions that are neither running nor the one to go back to", (t) => {
  const it = withUpdate(t);
  it.updater.start();
  it.updater.stop();
  const { versions } = installPaths(it.root);
  assert.equal(existsSync(path.join(versions, "1.0.0")), true);
  assert.equal(existsSync(path.join(versions, "0.9.0")), false);
});

test("installing again replaces the app and leaves your files alone", (t) => {
  const root = tempRoot(t);
  const source = tempRoot(t);
  mkdirSync(path.join(source, "src", "installed"), { recursive: true });
  writeFileSync(path.join(source, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(path.join(source, nodeName()), "node");
  writeFileSync(path.join(source, "src", "installed", "supervisor.ts"), "// new");
  const paths = installPaths(root);
  assert.equal(placeFiles(root, source), "1.2.3");
  writeFileSync(path.join(paths.user, ".env"), "KEY=mine");
  writeFileSync(path.join(paths.versions, "1.2.3", "left-over"), "");
  placeFiles(root, source);
  assert.equal(readFileSync(path.join(paths.user, ".env"), "utf8"), "KEY=mine");
  assert.equal(existsSync(path.join(paths.versions, "1.2.3", "left-over")), false);
  assert.equal(readFileSync(paths.supervisor, "utf8"), "// new");
  assert.deepEqual(readCurrent(paths.current), current("1.2.3"));
});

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
  assert.match(agent?.content ?? "", /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(agent?.content ?? "", /<string>\/Users\/a\/R &amp; D\/.*supervisor\.mts<\/string>/);

  const linux = systemEntries("/home/a/it's $1 100%", "linux", {}, "/home/a");
  const autostart = linux.find((entry) => entry.file.includes("autostart"));
  assert.equal(autostart?.file, "/home/a/.config/autostart/model-switchboard.desktop");
  // A desktop entry escapes $ for its quotes, then the backslash for the file, and doubles %.
  assert.match(autostart?.content ?? "", /^Exec="\/home\/a\/it's \\\\\$1 100%%\//m);
  const uninstall = linux.find((entry) => entry.file.endsWith("/uninstall"));
  assert.match(uninstall?.content ?? "", /it'\\''s \$1/);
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
      const mark = /"(\w+)\$PATH/.exec(args[1] ?? "")?.[1];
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
