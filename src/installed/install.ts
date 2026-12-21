import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  installPaths,
  LAUNCH_AGENT,
  launchAgentFile,
  nodeName,
  open,
  stop,
  writeCurrent,
} from "./supervisor.ts";

/**
 * Installs this copy for the signed-in user, and uninstalls it. The installers run it with the
 * Node they came with, from the unpacked archive:
 *
 *   node src/installed/install.ts install [--root <folder>] [--no-open]
 *   node src/installed/install.ts uninstall [--root <folder>]
 *
 * On Windows the Setup program adds the Start menu entry, the start at login and the entry in
 * Settings > Apps, so those are only made here on macOS and Linux.
 */

type Env = Record<string, string | undefined>;

const SOURCE = path.resolve(import.meta.dirname, "..", "..");
const NAME = "Model Switchboard";
/** How long to wait for a program's file that something else has open. */
const LOCKED_MS = 2_000;
const LOCKED_RETRY_MS = 20;

/** Where it goes when no folder is given: the place each system keeps one user's app data. */
export function defaultRoot(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = os.homedir(),
): string {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
    return path.win32.join(local, "ModelSwitchboard");
  }
  if (platform === "darwin") {
    return path.posix.join(home, "Library", "Application Support", "ModelSwitchboard");
  }
  return path.posix.join(
    env.XDG_DATA_HOME || path.posix.join(home, ".local", "share"),
    "model-switchboard",
  );
}

const xml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** An argument of a desktop entry's Exec line, which has quoting rules of its own. */
const execArg = (text: string) =>
  `"${text
    .replace(/[\\"`$]/g, "\\$&")
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "%%")}"`;
const shellArg = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

interface Entry {
  file: string;
  /** What it holds, or the program to copy there. */
  content: string | { program: string };
  executable?: boolean;
}

/**
 * Copies a program over another one, by renaming. macOS remembers the signature of a program that
 * has run, and can end the new one at its start when it was written into the same file.
 */
function replaceProgram(from: string, to: string): void {
  const temp = `${to}.new`;
  copyFileSync(from, temp);
  chmodSync(temp, 0o755);
  try {
    renameOver(temp, to);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Locked as well. The next install writes over it, and the first error says more.
    }
    throw error;
  }
}

function renameOver(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if (!isLocked(error)) throw error;
    if (!existsSync(to)) return renameOnceFree(from, to);
    // Windows doesn't replace a program that is running, such as one still waiting to open the
    // dashboard, but lets it be renamed. The updater removes it later.
    const old = `${to}.old`;
    rmSync(old, { force: true });
    renameOnceFree(to, old);
    try {
      renameOnceFree(from, to);
    } catch (again) {
      renameOnceFree(old, to);
      throw again;
    }
  }
}

/**
 * Whether Windows refused to rename a file because it's running or another program has it open, as
 * a virus scanner does for a moment with a new one.
 */
function isLocked(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code ?? "");
}

/** Renames a file, again while it's locked. Throws what still fails after LOCKED_MS. */
function renameOnceFree(from: string, to: string): void {
  const since = performance.now();
  for (;;) {
    try {
      return renameSync(from, to);
    } catch (error) {
      if (!isLocked(error) || performance.now() - since > LOCKED_MS) throw error;
    }
    // Sleeps without giving way, since nothing else runs during an install.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCKED_RETRY_MS);
  }
}

/** The files that start it at login, list it with the other apps, and uninstall it. */
export function systemEntries(
  root: string,
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = os.homedir(),
): Entry[] {
  const { node, supervisor } = installPaths(root, platform);
  const runAtLogin = [node, supervisor, "run"];
  // Any version can uninstall, and an update may have removed the one that was installed.
  const uninstaller = {
    file: path.posix.join(root, "uninstall"),
    content: `#!/bin/sh
cd ${shellArg(path.posix.join(root, "versions"))} || exit 1
for version in */; do
  exec ${shellArg(node)} "$version/src/installed/install.ts" uninstall --root ${shellArg(root)}
done
`,
    executable: true,
  };
  if (platform === "darwin") {
    const contents = path.posix.join(home, "Applications", `${NAME}.app`, "Contents");
    const strings = runAtLogin.map((arg) => `    <string>${xml(arg)}</string>`).join("\n");
    const plist = (body: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
</dict>
</plist>
`;
    return [
      uninstaller,
      {
        file: launchAgentFile(home),
        content: plist(`  <key>Label</key>
  <string>${LAUNCH_AGENT}</string>
  <key>ProgramArguments</key>
  <array>
${strings}
  </array>
  <key>RunAtLoad</key>
  <true/>`),
      },
      {
        file: path.posix.join(contents, "Info.plist"),
        content: plist(`  <key>CFBundleName</key>
  <string>${NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${LAUNCH_AGENT}.open</string>
  <key>CFBundleExecutable</key>
  <string>open</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>`),
      },
      // Runs open.sh below. See installer/macos/open.c for why the app isn't just the script.
      {
        file: path.posix.join(contents, "MacOS", "open"),
        content: { program: path.join(SOURCE, "open-app") },
      },
      {
        file: path.posix.join(contents, "Resources", "open.sh"),
        content: `exec ${shellArg(node)} ${shellArg(supervisor)} open\n`,
      },
    ];
  }
  if (platform === "win32") return [];
  const desktop = (exec: string[], extra: string) =>
    `[Desktop Entry]\nType=Application\nName=${NAME}\nComment=Route each prompt to the best AI model you have\nExec=${exec.map(execArg).join(" ")}\nTerminal=false\n${extra}\n`;
  const config = env.XDG_CONFIG_HOME || path.posix.join(home, ".config");
  const data = env.XDG_DATA_HOME || path.posix.join(home, ".local", "share");
  return [
    uninstaller,
    {
      file: path.posix.join(config, "autostart", "model-switchboard.desktop"),
      content: desktop(runAtLogin, "NoDisplay=true"),
    },
    {
      file: path.posix.join(data, "applications", "model-switchboard.desktop"),
      content: desktop([node, supervisor, "open"], "Categories=Utility;Development;"),
    },
  ];
}

/** Puts this copy in place under `root`, leaving what is yours there alone. */
export function placeFiles(root: string, source: string = SOURCE): string {
  const paths = installPaths(root);
  const { version } = JSON.parse(readFileSync(path.join(source, "package.json"), "utf8")) as {
    version: string;
  };
  const folder = path.join(paths.versions, version);
  for (const dir of [root, paths.user, paths.versions]) {
    // .env and your sessions are in here, so no other user of this computer may read it.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // Windows Setup unpacks straight into the version's folder. Real paths, since Node gives this
  // file's own, and the root can go through a link, such as a user folder moved to another drive.
  if (!existsSync(folder) || realpathSync(source) !== realpathSync(folder)) {
    const partial = `${folder}.partial`;
    rmSync(partial, { recursive: true, force: true });
    cpSync(source, partial, { recursive: true });
    rmSync(folder, { recursive: true, force: true });
    renameSync(partial, folder);
  }
  replaceProgram(path.join(folder, nodeName()), paths.node);
  copyFileSync(path.join(folder, "src", "installed", "supervisor.ts"), paths.supervisor);
  writeCurrent(paths.current, { version, previous: null, pending: false, failed: null });
  return version;
}

export async function install(root: string, options: { open?: boolean } = {}): Promise<boolean> {
  if (!(await stop(root))) {
    console.error(`${NAME} is still running. Restart your computer and install again.`);
    return false;
  }
  const version = placeFiles(root);
  for (const { file, content, executable } of systemEntries(root)) {
    mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === "string") {
      writeFileSync(file, content, { mode: executable ? 0o755 : 0o644 });
    } else {
      replaceProgram(content.program, file);
    }
  }
  console.log(`Installed ${NAME} ${version} in ${root}`);
  if (options.open === false) return true;
  const opened = await open(root);
  if (!opened) console.error(`It didn't start. See ${installPaths(root).log}`);
  return opened;
}

/** Removes everything but the folder with your keys, sessions and settings. */
export async function uninstall(root: string): Promise<boolean> {
  const paths = installPaths(root);
  if (!(await stop(root))) {
    console.error(`${NAME} is still running. Restart your computer and uninstall again.`);
    return false;
  }
  if (process.platform === "darwin" && existsSync(launchAgentFile())) {
    spawnSync("launchctl", ["bootout", `gui/${process.getuid?.()}/${LAUNCH_AGENT}`], {
      stdio: "ignore",
    });
  }
  for (const { file } of systemEntries(root)) rmSync(file, { force: true });
  if (process.platform === "darwin") {
    rmSync(path.join(os.homedir(), "Applications", `${NAME}.app`), {
      recursive: true,
      force: true,
    });
  }
  for (const item of [paths.current, paths.supervisor, paths.downloads]) {
    rmSync(item, { recursive: true, force: true });
  }
  // Last, since this may be running from them. Windows Setup removes them itself.
  if (process.platform !== "win32") {
    rmSync(paths.node, { force: true });
    rmSync(paths.versions, { recursive: true, force: true });
  }
  console.log(`Uninstalled ${NAME}. Your keys and sessions are still in ${paths.user}`);
  return true;
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const at = rest.indexOf("--root");
  const root = path.resolve(at >= 0 && rest[at + 1] ? (rest[at + 1] as string) : defaultRoot());
  if (command === "install") {
    process.exitCode = (await install(root, { open: !rest.includes("--no-open") })) ? 0 : 1;
  } else if (command === "uninstall") {
    process.exitCode = (await uninstall(root)) ? 0 : 1;
  } else {
    console.error("Usage: install.ts install | uninstall [--root <folder>] [--no-open]");
    process.exitCode = 2;
  }
}
