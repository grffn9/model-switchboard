/* Throwaway: watches the real macOS folder picker on a CI Mac. Never merged. */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd: string, args: string[], env = process.env) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000, env });
  return `${r.stdout ?? ""}${r.stderr ? ` [stderr ${r.stderr.trim()}]` : ""}`.trim();
};
const WINDOWS = `ObjC.import('CoreGraphics'); ObjC.import('Foundation');
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1|16, 0)));
list.filter(w => w.kCGWindowLayer < 20).map(w => w.kCGWindowOwnerName + '@' + w.kCGWindowLayer + ' ' + w.kCGWindowBounds.Width + 'x' + w.kCGWindowBounds.Height).join(' | ')`;
export const windows = () => sh("osascript", ["-l", "JavaScript", "-e", WINDOWS]);
export const front = () => sh("bash", ["-c", "lsappinfo info -only name $(lsappinfo front)"]);
const key = (code: number) =>
  sh("osascript", ["-e", `tell application "System Events" to key code ${code}`]);

test("probe", { skip: process.platform !== "darwin", timeout: 240000 }, async () => {
  const log = (...a: unknown[]) => console.log("PROBE", ...a);
  log(sh("sw_vers", []).replace(/\s+/g, " "));
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "h54-")));
  const odd = path.join(root, `José 日本 it's "q"; $(x) #1 50% \\b`);
  mkdirSync(odd);
  const ascii = path.join(root, "plain");
  const space = path.join(root, `it's a "b" #1 50%`);
  const accent = path.join(root, "José 日本");
  const slash = path.join(root, "a\\b");
  for (const d of [ascii, space, accent, slash]) mkdirSync(d);
  const echo = ["-e", "on run argv", "-e", "return POSIX path of (POSIX file (item 1 of argv))", "-e", "end run"];
  for (const d of [ascii, space, accent, slash, odd]) {
    log("echo no LANG", d, "=>", sh("osascript", [...echo, d], { PATH: process.env.PATH }));
    log("echo LANG", d, "=>", sh("osascript", [...echo, d], { PATH: process.env.PATH, LANG: "en_US.UTF-8" }));
  }
  const head = ['use framework "AppKit"', "use scripting additions", "on run argv", "current application's NSApplication's sharedApplication()'s activateIgnoringOtherApps:true"];
  const variants: Record<string, string> = {
    furl: "POSIX file (item 1 of argv)",
    alias: "(POSIX file (item 1 of argv)) as alias",
    nsurl: "(current application's NSURL's fileURLWithPath:(item 1 of argv)) as alias",
  };
  const attempt = async (name: string, lines: string[], d: string) => {
    sh("open", ["-a", "Safari"]);
    await sleep(1500);
    const child = spawn("osascript", [...lines.flatMap((l) => ["-e", l]), d], { stdio: "pipe" });
    let out = "";
    child.stdout.on("data", (x) => (out += x));
    child.stderr.on("data", (x) => (out += x));
    await sleep(3500);
    key(36);
    await sleep(1200);
    log(name, d.slice(root.length), "=>", out.trim().replace(root, "ROOT"), child.exitCode);
    child.kill();
  };
  for (const [name, loc] of Object.entries(variants)) {
    for (const d of [ascii, space, accent, slash]) {
      await attempt(name, [...head, `return POSIX path of (choose folder with prompt "x" default location (${loc}))`, "end run"], d);
    }
  }
});
