import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultRoot, systemEntries } from "../src/installed/install.ts";
import { installPaths, stop, startInBackground, whenReady } from "../src/installed/supervisor.ts";

/**
 * Checks an installer on the system it just ran on, in .github/workflows/installers.yml. It looks
 * at the signed-in user's own install, so don't run it on a computer you use.
 *
 *   node installer/smoke.ts installed   The dashboard answers, and stops and starts again
 *   node installer/smoke.ts removed     Nothing is left but what was yours
 */

const root = defaultRoot();
const paths = installPaths(root);

async function answers(url: string): Promise<boolean> {
  return fetch(url).then(
    (response) => response.ok,
    () => false,
  );
}

/** Runs something with the installed Node, as a click in the Start menu does while it waits. */
async function holdNode(): Promise<() => Promise<void>> {
  const child = spawn(paths.node, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(child, "spawn");
  return async () => {
    child.kill();
    await once(child, "exit");
  };
}

/** Runs the Windows Setup program again while the Node it has to replace is in use. */
async function setupInUse(): Promise<void> {
  const setup = path.join(import.meta.dirname, "..", "dist", "ModelSwitchboard-Setup.exe");
  const run = () =>
    spawnSync(setup, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], {
      stdio: "ignore",
      timeout: 240_000,
    }).status;
  const first = await holdNode();
  assert.equal(run(), 0, "Setup failed while its Node was in use");
  assert.ok(existsSync(`${paths.node}.old`), "the Node in use wasn't moved aside");
  assert.ok(await whenReady(root), "the dashboard didn't start after that");
  // Now the one moved aside is in use too, so there's nowhere to put this one.
  const second = await holdNode();
  assert.equal(run(), 4, "Setup didn't say that it failed");
  assert.ok(await whenReady(root), "the version there was isn't running again");
  await Promise.all([first(), second()]);
  assert.equal(run(), 0, "Setup failed once nothing was in use");
  assert.ok(await whenReady(root), "the dashboard didn't start in the end");
}

const what = process.argv[2];
if (what === "installed") {
  const url = await whenReady(root);
  assert.equal(url, "http://localhost:4319", "the dashboard didn't start");
  const response = await fetch(`${url}/api/setup`);
  const setup = (await response.json()) as { complete: boolean; envFile: string };
  assert.equal(setup.complete, false, "a new install opens on setup");
  assert.equal(path.relative(paths.user, setup.envFile), ".env", "keys go outside the app");
  const autopilot = await fetch(`${url}/api/autopilot`).then((answer) => answer.json());
  assert.equal((autopilot as { enabled: boolean }).enabled, false, "autopilot starts off");
  for (const { file } of systemEntries(root)) assert.ok(existsSync(file), `${file} is missing`);

  assert.equal(await stop(root), true, "it didn't stop");
  assert.equal(await answers(`${url}/`), false, "it still answers after stopping");
  if (process.platform === "darwin") {
    // As a click in Finder does it, which a script-only app fails on a Mac without Rosetta.
    const app = path.join(os.homedir(), "Applications", "Model Switchboard.app");
    const arches = execFileSync("lipo", ["-archs", path.join(app, "Contents", "MacOS", "open")]);
    assert.deepEqual(String(arches).trim().split(" ").sort(), ["arm64", "x86_64"]);
    execFileSync("open", [app]);
  } else {
    startInBackground(root);
  }
  assert.equal(await whenReady(root), url, "it didn't start again");
  if (process.platform === "win32") await setupInUse();
  console.log(`Installed in ${root} and running at ${url}`);
} else if (what === "removed") {
  assert.equal(await answers("http://localhost:4319/"), false, "the dashboard still runs");
  const old = `${paths.node}.old`;
  for (const gone of [paths.versions, paths.node, old, paths.supervisor, paths.current]) {
    assert.equal(existsSync(gone), false, `${gone} is still there`);
  }
  for (const { file } of systemEntries(root)) {
    assert.equal(existsSync(file), false, `${file} is still there`);
  }
  assert.ok(existsSync(paths.user), "your own files were removed");
  console.log(`Uninstalled, with ${paths.user} kept`);
} else {
  console.error("Usage: node installer/smoke.ts installed | removed");
  process.exitCode = 2;
}
