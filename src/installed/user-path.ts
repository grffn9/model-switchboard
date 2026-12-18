import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";

type Env = Record<string, string | undefined>;
/** Runs a program and returns what it prints, or null when it fails or takes too long. */
export type Ask = (command: string, args: string[]) => Promise<string | null>;

const MARK = "__SWITCHBOARD_PATH__";

const askProgram: Ask = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 10_000, windowsHide: true }, (error, stdout) =>
      resolve(error ? null : stdout),
    );
  });

export interface UserPathOptions {
  platform?: NodeJS.Platform;
  env?: Env;
  home?: string;
  shell?: string | null;
  /** The folder of the Node this runs on. */
  nodeDir?: string;
  ask?: Ask;
}

function loginShell(): string | null {
  try {
    return os.userInfo().shell;
  } catch {
    return null;
  }
}

/** The PATH a new terminal would get, or null when that can't be told. */
async function terminalPath(platform: NodeJS.Platform, env: Env, shell: string | null, ask: Ask) {
  if (platform === "win32") {
    // Base64, since a console's own encoding garbles a user name such as José in the path.
    const script =
      "$p = 'Machine','User' | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) };" +
      "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p -join ';'))";
    const powershell = path.win32.join(
      env.SystemRoot ?? "C:\\Windows",
      "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    const answer = await ask(powershell, ["-NoProfile", "-NonInteractive", "-Command", script]);
    return answer ? Buffer.from(answer.trim(), "base64").toString("utf8") : null;
  }
  if (!shell) return null;
  // Marked, since a shell's startup files may print lines of their own.
  const answer = await ask(shell, ["-ilc", `printf '%s' "${MARK}$PATH${MARK}"`]);
  return answer?.split(MARK)[1] ?? null;
}

/**
 * The PATH for an installed copy. One started at login can have a bare PATH, and never sees a
 * change made since, so a CLI you just installed would go on looking absent. This asks for the
 * PATH a new terminal gets, then adds the folders CLIs usually go in, and last the Node this app
 * came with, for CLIs that need one when you have none.
 */
export async function userPath(options: UserPathOptions = {}): Promise<string> {
  const {
    platform = process.platform,
    env = process.env,
    home = os.homedir(),
    shell = loginShell(),
    nodeDir = path.dirname(process.execPath),
    ask = askProgram,
  } = options;
  const flavor = platform === "win32" ? path.win32 : path.posix;
  const usual =
    platform === "win32"
      ? [flavor.join(home, ".local", "bin")]
      : [flavor.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const fresh = await terminalPath(platform, env, shell, ask);
  const folders = [
    ...(fresh ?? "").split(flavor.delimiter),
    ...(env.PATH ?? env.Path ?? "").split(flavor.delimiter),
    ...usual,
    nodeDir,
  ];
  return [...new Set(folders.map((folder) => folder.trim()).filter(Boolean))].join(
    flavor.delimiter,
  );
}
