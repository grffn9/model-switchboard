import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { canPickFolder, FolderPickerError, pickFolder } from "../src/folder-picker.ts";

interface Call {
  command: string;
  args: string[];
  options: SpawnOptions;
}

/** A picker the test finishes by hand: what it prints, how it exits, or that it is missing. */
type Outcome =
  { code: number; stdout?: string | Buffer; stderr?: string } | { missing: true } | { hang: true };

/** Records each launch and plays back one outcome per launch, in order. */
function fakeSpawn(...outcomes: Outcome[]) {
  const calls: Call[] = [];
  let killed = 0;
  const spawn = (command: string, args: string[], options: SpawnOptions) => {
    calls.push({ command, args, options });
    const outcome = outcomes.shift() ?? { code: 0 };
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() {
        killed += 1;
        queueMicrotask(() => child.emit("close", null, "SIGTERM"));
        return true;
      },
    });
    setImmediate(() => {
      if ("missing" in outcome) {
        child.emit(
          "error",
          Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" }),
        );
        return;
      }
      if ("hang" in outcome) return;
      if (outcome.stdout !== undefined) child.stdout.emit("data", Buffer.from(outcome.stdout));
      if (outcome.stderr !== undefined) child.stderr.emit("data", Buffer.from(outcome.stderr));
      child.emit("close", outcome.code, null);
    });
    return child as unknown as ChildProcess;
  };
  return { calls, spawn, killed: () => killed };
}

const DESKTOP = { DISPLAY: ":0" };

test("Windows opens the Explorer folder picker and returns the folder chosen", async () => {
  const picked = "C:\\Users\\José\\dev\\model-switchboard";
  const { calls, spawn } = fakeSpawn({ code: 0, stdout: `\uFEFF${picked}\r\n` });
  const folder = await pickFolder({ platform: "win32", env: {}, spawn });
  assert.equal(folder, picked);
  assert.equal(calls[0]?.command, "powershell");
  assert.ok(calls[0]?.args.includes("-STA"), "the dialog needs a single-threaded apartment");
  assert.ok(calls[0]?.args.includes("-NoProfile"));
  assert.equal(calls[0]?.options.windowsHide, true);
});

test("macOS opens Finder's folder picker and drops the trailing slash", async () => {
  const { calls, spawn } = fakeSpawn({ code: 0, stdout: "/Users/me/dev/app/\n" });
  assert.equal(await pickFolder({ platform: "darwin", env: {}, spawn }), "/Users/me/dev/app");
  assert.equal(calls[0]?.command, "osascript");
  assert.match(calls[0]?.args.join(" ") ?? "", /choose folder/);

  const root = fakeSpawn({ code: 0, stdout: "/\n" });
  assert.equal(await pickFolder({ platform: "darwin", env: {}, spawn: root.spawn }), "/");
});

test("Linux uses zenity, or kdialog first on KDE, and falls back to the other", async () => {
  const gnome = fakeSpawn({ code: 0, stdout: "/home/me/dev/app\n" });
  assert.equal(
    await pickFolder({ platform: "linux", env: DESKTOP, spawn: gnome.spawn }),
    "/home/me/dev/app",
  );
  assert.equal(gnome.calls[0]?.command, "zenity");
  assert.ok(gnome.calls[0]?.args.includes("--directory"));

  const kde = fakeSpawn({ code: 0, stdout: "/home/me/dev/app\n" });
  const env = { ...DESKTOP, XDG_CURRENT_DESKTOP: "KDE" };
  await pickFolder({ platform: "linux", env, spawn: kde.spawn });
  assert.equal(kde.calls[0]?.command, "kdialog");
  assert.ok(kde.calls[0]?.args.includes("--getexistingdirectory"));

  const fallback = fakeSpawn({ missing: true }, { code: 0, stdout: "/srv/app\n" });
  assert.equal(
    await pickFolder({ platform: "linux", env: DESKTOP, spawn: fallback.spawn }),
    "/srv/app",
  );
  assert.deepEqual(
    fallback.calls.map((call) => call.command),
    ["zenity", "kdialog"],
  );
});

test("cancelling the picker returns null on every platform", async () => {
  const windows = fakeSpawn({ code: 0, stdout: "" });
  assert.equal(await pickFolder({ platform: "win32", env: {}, spawn: windows.spawn }), null);

  const mac = fakeSpawn({ code: 1, stderr: "execution error: User canceled. (-128)\n" });
  assert.equal(await pickFolder({ platform: "darwin", env: {}, spawn: mac.spawn }), null);

  const linux = fakeSpawn({ code: 1 });
  assert.equal(await pickFolder({ platform: "linux", env: DESKTOP, spawn: linux.spawn }), null);
});

test("the picker opens in the start folder, passed as data rather than as code", async () => {
  const start = `C:\\dev\\it's "quoted"; $(calc)`;
  const windows = fakeSpawn({ code: 0, stdout: "" });
  await pickFolder({ platform: "win32", env: {}, spawn: windows.spawn, start });
  assert.equal(windows.calls[0]?.options.env?.SWITCHBOARD_PICKER_START, start);
  assert.ok(!windows.calls[0]?.args.some((arg) => arg.includes(start)));

  const unixStart = `/home/me/it's "quoted"`;
  const mac = fakeSpawn({ code: 1, stderr: "(-128)" });
  await pickFolder({ platform: "darwin", env: {}, spawn: mac.spawn, start: unixStart });
  assert.equal(mac.calls[0]?.args.at(-1), unixStart);
  assert.ok(!mac.calls[0]?.args.slice(0, -1).some((arg) => arg.includes(unixStart)));

  const gnome = fakeSpawn({ code: 1 });
  await pickFolder({ platform: "linux", env: DESKTOP, spawn: gnome.spawn, start: "/home/me" });
  assert.ok(gnome.calls[0]?.args.includes("--filename=/home/me/"));

  const kde = fakeSpawn({ code: 1 });
  const env = { ...DESKTOP, XDG_CURRENT_DESKTOP: "KDE" };
  await pickFolder({ platform: "linux", env, spawn: kde.spawn, start: "/home/me" });
  const args = kde.calls[0]?.args ?? [];
  assert.equal(args[args.indexOf("--getexistingdirectory") + 1], "/home/me");
});

test("the picker gets no API keys or GitHub tokens", async () => {
  const { calls, spawn } = fakeSpawn({ code: 0, stdout: "" });
  const env = { PATH: "C:\\Windows", ANTHROPIC_API_KEY: "secret", GH_TOKEN: "secret" };
  await pickFolder({ platform: "win32", env, spawn });
  const childEnv = calls[0]?.options.env ?? {};
  assert.equal(childEnv.PATH, "C:\\Windows");
  assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(childEnv.GH_TOKEN, undefined);
});

test("no picker installed, or no screen, is reported as unavailable", async () => {
  const none = fakeSpawn({ missing: true }, { missing: true });
  await assert.rejects(
    pickFolder({ platform: "linux", env: DESKTOP, spawn: none.spawn }),
    (error: unknown) =>
      error instanceof FolderPickerError &&
      error.unavailable &&
      /zenity or kdialog/.test(error.message),
  );

  const headless = fakeSpawn();
  await assert.rejects(
    pickFolder({ platform: "linux", env: {}, spawn: headless.spawn }),
    (error: unknown) => error instanceof FolderPickerError && error.unavailable,
  );
  assert.equal(headless.calls.length, 0);
});

test("a picker that fails reports why", async () => {
  const { spawn } = fakeSpawn({ code: 1, stderr: "Add-Type : compile error\r\nmore detail\r\n" });
  await assert.rejects(
    pickFolder({ platform: "win32", env: {}, spawn }),
    (error: unknown) =>
      error instanceof FolderPickerError &&
      !error.unavailable &&
      /Add-Type : compile error/.test(error.message),
  );
});

test("aborting closes the picker and returns null", async () => {
  const { spawn, killed } = fakeSpawn({ hang: true });
  const controller = new AbortController();
  const picking = pickFolder({ platform: "win32", env: {}, spawn, signal: controller.signal });
  setImmediate(() => controller.abort());
  assert.equal(await picking, null);
  assert.equal(killed(), 1);
});

test("a folder picker can open on Windows, macOS and Linux desktops, not over bare SSH", () => {
  assert.equal(canPickFolder("win32", {}), true);
  assert.equal(canPickFolder("darwin", {}), true);
  assert.equal(canPickFolder("linux", {}), false);
  assert.equal(canPickFolder("linux", { DISPLAY: "" }), false);
  assert.equal(canPickFolder("linux", DESKTOP), true);
  assert.equal(canPickFolder("linux", { WAYLAND_DISPLAY: "wayland-0" }), true);
});
