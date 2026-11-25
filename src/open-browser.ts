import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";

type Env = Record<string, string | undefined>;

/** A browser started from here keeps its environment, so it never gets the dashboard's keys. */
const SECRET_ENV = /(_API_KEY$|^ANTHROPIC_|^(GH|GITHUB|COPILOT_GITHUB)_TOKEN$)/i;

/** The environment for a desktop app started from here: everything but API keys and tokens. */
export function launcherEnv(env: Env): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !SECRET_ENV.test(key)) childEnv[key] = value;
  }
  return childEnv;
}

export interface OpenBrowserOptions {
  platform?: NodeJS.Platform;
  env?: Env;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  log?: (message: string) => void;
}

/** Opens the URL in the default browser. A failure is logged and never stops the server. */
export function openBrowser(url: string, options: OpenBrowserOptions = {}): void {
  const {
    platform = process.platform,
    env = process.env,
    spawn = nodeSpawn,
    log = console.warn,
  } = options;
  let reported = false;
  const fail = (reason: string) => {
    if (reported) return;
    reported = true;
    log(`Could not open a browser (${reason}). Open ${url} yourself.`);
  };

  const { command, args } = browserCommand(url, platform);
  try {
    const child = spawn(command, args, {
      env: launcherEnv(env),
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", (error) => fail(error.message));
    child.on("exit", (code) => {
      if (code) fail(`${command} ended with exit code ${code}`);
    });
    // The launcher must not keep the server process alive.
    child.unref();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

const OFF = new Set(["false", "0", "no", "off"]);

/**
 * True when the server was started with --open (as npm start does), the user has not turned it
 * off, and there is a screen to open a browser on.
 */
export function shouldOpenBrowser(argv: string[], env: Env, platform: NodeJS.Platform): boolean {
  if (!argv.includes("--open")) return false;
  if (OFF.has(env.SWITCHBOARD_OPEN_BROWSER?.trim().toLowerCase() ?? "")) return false;
  return hasScreen(platform, env);
}

/** Windows and macOS always have one; elsewhere it takes X11 or Wayland, which SSH lacks. */
export function hasScreen(platform: NodeJS.Platform, env: Env): boolean {
  if (platform === "win32" || platform === "darwin") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** The command that opens a URL in the user's default browser. */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "open", args: [url] };
  // The empty argument is start's window title, so the URL is never taken for one.
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", url] };
  return { command: "xdg-open", args: [url] };
}
