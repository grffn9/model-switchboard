/* Throwaway: watches the real macOS folder picker on a CI Mac. Never merged. */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pickFolder } from "../src/folder-picker.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd: string, args: string[], env = process.env) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000, env });
  return `${r.stdout ?? ""}${r.stderr ? ` [stderr ${r.stderr.trim()}]` : ""}`.trim();
};
const WINDOWS = `ObjC.import('CoreGraphics'); ObjC.import('Foundation');
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1|16, 0)));
list.filter(w => w.kCGWindowLayer < 20).map(w => w.kCGWindowOwnerName + '@' + w.kCGWindowLayer + ' ' + w.kCGWindowBounds.Width + 'x' + w.kCGWindowBounds.Height).join(' | ')`;
const windows = () => sh("osascript", ["-l", "JavaScript", "-e", WINDOWS]);
const front = () => sh("bash", ["-c", "lsappinfo info -only name $(lsappinfo front)"]);
const key = (code: number) =>
  sh("osascript", ["-e", `tell application "System Events" to key code ${code}`]);

test("probe", { skip: process.platform !== "darwin", timeout: 240000 }, async () => {
  const log = (...a: unknown[]) => console.log("PROBE", ...a);
  log(sh("sw_vers", []).replace(/\s+/g, " "));
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "h54-")));
  const odd = path.join(root, `José 日本 it's "q"; $(x) #1 50% \\b`);
  mkdirSync(odd);
  log(
    "utf8 without LANG",
    sh("osascript", ["-e", "on run argv", "-e", "return POSIX path of (POSIX file (item 1 of argv))", "-e", "end run", odd], { PATH: process.env.PATH }) === odd,
  );
  const refront = async () => {
    sh("open", ["-a", "Safari"]);
    await sleep(4000);
  };
  const choose = `POSIX path of (choose folder with prompt "x" default location (POSIX file "${root}"))`;
  for (const [name, args] of [
    ["plain", ["-e", choose]],
    ["tell me to activate", ["-e", "tell me to activate", "-e", choose]],
  ] as [string, string[]][]) {
    await refront();
    log(name, "before", front(), "::", windows());
    const child = spawn("osascript", args, { stdio: "pipe" });
    child.stdout.on("data", (d) => log(name, "out", String(d)));
    child.stderr.on("data", (d) => log(name, "err", String(d)));
    await sleep(5000);
    log(name, "during", front(), "::", windows());
    log(name, "escape", key(53));
    await sleep(1500);
    log(name, "exit after escape", child.exitCode);
    child.kill();
    await sleep(1000);
  }
  for (const act of ["escape", "return", "abort"] as const) {
    await refront();
    const c = new AbortController();
    let done: unknown = "still open";
    const t = Date.now();
    void pickFolder({ start: odd, signal: c.signal }).then(
      (v) => (done = { value: v, same: v === odd, ms: Date.now() - t }),
      (e) => (done = `failed ${e}`),
    );
    await sleep(5000);
    log("ours", act, "during", front(), "::", windows(), "::", done);
    if (act === "escape") log(key(53));
    if (act === "return") log(key(36));
    if (act === "abort") c.abort();
    await sleep(2000);
    log("ours", act, "after", done, "::", sh("pgrep", ["-fl", "osascript"]), "::", windows());
    c.abort();
    await sleep(1000);
  }
});
