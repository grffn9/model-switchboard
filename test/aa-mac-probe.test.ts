/* Throwaway: watches the real macOS folder picker on a CI Mac. Never merged. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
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
  const link = path.join(root, "link");
  symlinkSync(ascii, link);
  const original = [
    "on run argv",
    `if (count of argv) is 0 then return POSIX path of (choose folder with prompt "x")`,
    `return POSIX path of (choose folder with prompt "x" default location (POSIX file (item 1 of argv)))`,
    "end run",
  ];
  // The original never gets the keyboard, so it is brought forward from outside to press Return.
  const tryOriginal = async (d: string) => {
    sh("open", ["-a", "Safari"]);
    await sleep(1500);
    const child = spawn("osascript", [...original.flatMap((l) => ["-e", l]), d], { stdio: "pipe" });
    let out = "";
    child.stdout.on("data", (x) => (out += x));
    child.stderr.on("data", (x) => (out += x));
    await sleep(5000);
    sh("osascript", ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${child.pid}) to true`]);
    await sleep(1000);
    log("orig front", front());
    key(36);
    await sleep(2500);
    log("original", d.slice(root.length), "=>", out.trim().replace(root, "ROOT"), child.exitCode);
    child.kill();
  };
  const ours = async (d: string | undefined, act: string) => {
    sh("open", ["-a", "Safari"]);
    await sleep(1500);
    const c = new AbortController();
    let done: unknown = "still open";
    void pickFolder({ start: d, signal: c.signal }).then(
      (v) => (done = JSON.stringify({ v: v?.replace(root, "ROOT"), same: v === d, nfc: v?.normalize("NFC") === d, real: v ? existsSync(v) : null })),
      (e) => (done = `failed ${e}`),
    );
    await sleep(4000);
    const during = `${front()} :: ${windows()}`;
    if (act === "escape") key(53);
    if (act === "return") key(36);
    if (act === "abort") c.abort();
    await sleep(2500);
    log("ours", act, d?.slice(root.length), "during", during, "=>", done, "left:", sh("pgrep", ["-f", "choose folder"]), windows());
    c.abort();
  };
  await ours(ascii, "return");
  for (const d of [ascii, space, accent]) await tryOriginal(d);
  for (const d of [ascii, space, accent, slash, odd, link, "/", undefined]) await ours(d, "return");
  await ours(ascii, "escape");
  await ours(ascii, "abort");
  await ours(path.join(root, "missing"), "escape");
});
