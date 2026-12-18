import path from "node:path";

/** Set by the supervisor (supervisor.ts) for an installed copy: the folder it is installed in. */
export const INSTALL_ENV = "SWITCHBOARD_INSTALL";

type Env = Record<string, string | undefined>;

/**
 * Reads where this copy is installed, or null for a git checkout, and takes it out of the
 * environment. The CLIs, MCP servers and checks the dashboard starts inherit that environment, and
 * one that ran a switchboard of its own, such as this repo's tests, must not use your data.
 */
export function takeInstallRoot(env: Env): string | null {
  const root = env[INSTALL_ENV]?.trim();
  delete env[INSTALL_ENV];
  return root ? path.resolve(root) : null;
}

export const INSTALL_ROOT = takeInstallRoot(process.env);
