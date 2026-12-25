import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type {
  Account,
  Config,
  OutputEvent,
  RoutedAdapter,
  RoutedBackend,
  RoutedInput,
} from "../src/types.ts";

export function makeBackend(overrides: Partial<RoutedBackend> & { id: string }): RoutedBackend {
  return {
    label: overrides.id,
    account: "main",
    adapter: "openai",
    model: "test-model",
    efforts: [],
    trust: "high",
    skills: { chat: 7, code: 7, reasoning: 7, writing: 7, summarize: 7 },
    speed: 5,
    bias: 0,
    requestWeight: 1,
    price: { input: 0, output: 0 },
    requiresEnv: [],
    env: {},
    ...overrides,
  };
}

export function makeAccount(id: string, overrides: Partial<Account> = {}): Account {
  return { id, label: id, kind: "subscription", limits: [], limitScope: "account", ...overrides };
}

export function makeConfig(
  backends: RoutedBackend[],
  accounts: Account[] = [makeAccount("main")],
  decisionBackends: string[] = [],
): Config {
  return {
    router: { decisionBackends, decisionTimeoutMs: 1000, reserve: 0.05, maxFallbacks: 3 },
    accounts: new Map(accounts.map((account) => [account.id, account])),
    creditAccounts: new Set(),
    backends,
    mcpServers: [],
    workspaces: { roots: [] },
    autopilot: {
      enabled: false,
      repos: [],
      pollMs: 300_000,
      maxRunning: 1,
      maxPerDay: 5,
      fixRounds: 2,
      labelers: [],
      askMinutes: 3,
    },
    apps: { folder: os.tmpdir(), private: true, maxGoals: 40, goalTries: 3, planAhead: 0 },
  };
}

export type Script = (input: RoutedInput) => AsyncIterable<OutputEvent>;

/** Routes every adapter to a per-backend script and records which backends were called. */
export function scriptedAdapters(scripts: Record<string, Script>) {
  const calls: { backend: string; input: RoutedInput }[] = [];
  const adapter: RoutedAdapter = (backend, input) => {
    calls.push({ backend: backend.id, input });
    const script = scripts[backend.id];
    if (!script) throw new Error(`No script for ${backend.id}`);
    return script(input);
  };
  const adapters = Object.fromEntries(
    ["copilot", "agy", "claude-cli", "codex", "openai", "gemini", "anthropic", "decisions"].map(
      (name) => [name, adapter],
    ),
  ) as Record<string, RoutedAdapter>;
  return { adapters, calls };
}

export function replies(text: string): Script {
  return async function* () {
    yield { type: "text", text };
  };
}

const antFolders: string[] = [];

/**
 * Makes a config folder laid out the way `ant auth login` leaves it, for ANTHROPIC_CONFIG_DIR.
 * `loggedOut` profiles keep their config but lose their tokens.
 */
export function antFolder(
  profiles: string[] = ["default"],
  options: { active?: string; loggedOut?: string[]; token?: string } = {},
): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-ant-"));
  antFolders.push(dir);
  mkdirSync(path.join(dir, "configs"));
  mkdirSync(path.join(dir, "credentials"));
  for (const profile of profiles) {
    const config = { version: "1.0", authentication: { type: "user_oauth", client_id: "test" } };
    writeFileSync(path.join(dir, "configs", `${profile}.json`), JSON.stringify(config));
    if (options.loggedOut?.includes(profile)) continue;
    const credentials = {
      version: "1.0",
      type: "oauth_token",
      access_token: options.token ?? "sign-in-token",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    };
    writeFileSync(path.join(dir, "credentials", `${profile}.json`), JSON.stringify(credentials), {
      mode: 0o600,
    });
  }
  if (options.active) writeFileSync(path.join(dir, "active_config"), `${options.active}\n`);
  return dir;
}

export function removeAntFolders(): void {
  for (const dir of antFolders.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function fails(error: Error): Script {
  // eslint-disable-next-line require-yield
  return async function* () {
    throw error;
  };
}

/** A port nothing is listening on. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** What a test finds beside a damaged state file, and what was logged about it. */
export function damagedState(t: TestContext, file: string) {
  const logged = t.mock.method(console, "error", () => {});
  return {
    /** The text of each kept original. Fails on any other file left beside the state file. */
    kept(): string[] {
      const { dir, base } = path.parse(file);
      const others = readdirSync(dir).filter((name) => name !== base);
      for (const name of others) assert.ok(name.startsWith(`${base}.damaged-`), name);
      return others.map((name) => readFileSync(path.join(dir, name), "utf8"));
    },
    /** The full path of each kept original. */
    paths(): string[] {
      const { dir, base } = path.parse(file);
      return readdirSync(dir)
        .filter((name) => name.startsWith(`${base}.damaged-`))
        .map((name) => path.join(dir, name));
    },
    log: () => logged.mock.calls.flatMap((call) => call.arguments.map(String)).join("\n"),
  };
}
