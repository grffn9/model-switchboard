import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { browserCommand, openBrowser, shouldOpenBrowser } from "../src/open-browser.ts";

/** Records each launch and hands back a child the test can make fail. */
function fakeSpawn() {
  const calls: { command: string; args: string[]; options: SpawnOptions }[] = [];
  const child = Object.assign(new EventEmitter(), { unrefed: false, unref() {} });
  child.unref = () => {
    child.unrefed = true;
  };
  const spawn = (command: string, args: string[], options: SpawnOptions) => {
    calls.push({ command, args, options });
    return child as unknown as ChildProcess;
  };
  return { calls, child, spawn };
}

test("openBrowser starts the launcher without tying it to the server", () => {
  const { calls, child, spawn } = fakeSpawn();
  openBrowser(URL, { platform: "darwin", env: { PATH: "/usr/bin" }, spawn, log: () => {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, "open");
  assert.deepEqual(calls[0]?.args, [URL]);
  assert.equal(calls[0]?.options.stdio, "ignore");
  assert.equal(calls[0]?.options.windowsHide, true);
  assert.equal(child.unrefed, true);
});

test("the launcher gets no API keys or GitHub tokens", () => {
  const { calls, spawn } = fakeSpawn();
  const env = {
    PATH: "/usr/bin",
    DISPLAY: ":0",
    ANTHROPIC_API_KEY: "secret",
    ANTHROPIC_PROFILE: "work",
    OPENROUTER_API_KEY: "secret",
    gemini_api_key: "secret",
    GH_TOKEN: "secret",
    GITHUB_TOKEN: "secret",
    COPILOT_GITHUB_TOKEN: "secret",
  };
  openBrowser(URL, { platform: "linux", env, spawn, log: () => {} });
  assert.deepEqual(calls[0]?.options.env, { PATH: "/usr/bin", DISPLAY: ":0" });
});

test("the launcher gets no CLI sign-in tokens either", () => {
  const { calls, spawn } = fakeSpawn();
  const env = {
    PATH: "/usr/bin",
    CODEX_ACCESS_TOKEN: "secret",
    CLAUDE_CODE_OAUTH_TOKEN: "secret",
  };
  openBrowser(URL, { platform: "darwin", env, spawn, log: () => {} });
  assert.deepEqual(calls[0]?.options.env, { PATH: "/usr/bin" });
});

test("a launcher that is missing or fails is logged with the URL, not thrown", () => {
  const logged: string[] = [];
  const log = (message: string) => logged.push(message);

  const missing = fakeSpawn();
  openBrowser(URL, { platform: "linux", env: {}, spawn: missing.spawn, log });
  missing.child.emit(
    "error",
    Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" }),
  );

  const failed = fakeSpawn();
  openBrowser(URL, { platform: "linux", env: {}, spawn: failed.spawn, log });
  failed.child.emit("exit", 3, null);

  const throws = () => {
    throw new Error("spawn EINVAL");
  };
  openBrowser(URL, { platform: "win32", env: {}, spawn: throws, log });

  assert.equal(logged.length, 3);
  for (const line of logged)
    assert.match(line, /Could not open a browser.*http:\/\/localhost:4319/);
  assert.match(logged[0] ?? "", /ENOENT/);
  assert.match(logged[1] ?? "", /exit code 3/);
  assert.match(logged[2] ?? "", /EINVAL/);
});

test("a launcher that succeeds logs nothing", () => {
  const logged: string[] = [];
  const { child, spawn } = fakeSpawn();
  openBrowser(URL, { platform: "darwin", env: {}, spawn, log: (line) => logged.push(line) });
  child.emit("exit", 0, null);
  assert.deepEqual(logged, []);
});

const URL = "http://localhost:4319";
const OPEN = ["node", "src/main.ts", "--open"];

test("npm start opens the browser, and npm run dev does not reopen it on every restart", () => {
  const pkg = JSON.parse(
    readFileSync(path.resolve(import.meta.dirname, "..", "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  assert.ok(pkg.scripts.start?.split(" ").includes("--open"));
  assert.ok(!pkg.scripts.dev?.split(" ").includes("--open"));
});

test("shouldOpenBrowser opens only when started with --open", () => {
  assert.equal(shouldOpenBrowser(OPEN, {}, "win32"), true);
  assert.equal(shouldOpenBrowser(OPEN, {}, "darwin"), true);
  assert.equal(shouldOpenBrowser(["node", "src/main.ts"], {}, "win32"), false);
});

test("SWITCHBOARD_OPEN_BROWSER turns opening off", () => {
  for (const value of ["false", "0", "no", "off", " FALSE "]) {
    assert.equal(shouldOpenBrowser(OPEN, { SWITCHBOARD_OPEN_BROWSER: value }, "win32"), false);
  }
  for (const value of ["true", "1", ""]) {
    assert.equal(shouldOpenBrowser(OPEN, { SWITCHBOARD_OPEN_BROWSER: value }, "win32"), true);
  }
});

test("Linux with no display, such as a VPS over SSH, opens nothing", () => {
  assert.equal(shouldOpenBrowser(OPEN, {}, "linux"), false);
  assert.equal(shouldOpenBrowser(OPEN, { DISPLAY: "" }, "linux"), false);
  assert.equal(shouldOpenBrowser(OPEN, { DISPLAY: ":0" }, "linux"), true);
  assert.equal(shouldOpenBrowser(OPEN, { WAYLAND_DISPLAY: "wayland-0" }, "linux"), true);
});

test("browserCommand uses each platform's default-browser launcher", () => {
  assert.deepEqual(browserCommand(URL, "darwin"), { command: "open", args: [URL] });
  assert.deepEqual(browserCommand(URL, "linux"), { command: "xdg-open", args: [URL] });
  assert.deepEqual(browserCommand(URL, "freebsd"), { command: "xdg-open", args: [URL] });
  assert.deepEqual(browserCommand(URL, "win32"), {
    command: "cmd",
    args: ["/c", "start", "", URL],
  });
});
