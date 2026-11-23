import type {
  Account,
  Adapter,
  AdapterName,
  Backend,
  Config,
  GenerateInput,
  OutputEvent,
} from "../src/types.ts";

export function makeBackend(overrides: Partial<Backend> & { id: string }): Backend {
  return {
    label: overrides.id,
    account: "main",
    adapter: "openai",
    model: "test-model",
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
  return { id, label: id, kind: "subscription", limits: [], ...overrides };
}

export function makeConfig(
  backends: Backend[],
  accounts: Account[] = [makeAccount("main")],
  decisionBackends: string[] = [],
): Config {
  return {
    router: { decisionBackends, decisionTimeoutMs: 1000, reserve: 0.05, maxFallbacks: 3 },
    accounts: new Map(accounts.map((account) => [account.id, account])),
    backends,
    mcpServers: [],
  };
}

export type Script = (input: GenerateInput) => AsyncIterable<OutputEvent>;

/** Routes every adapter to a per-backend script and records which backends were called. */
export function scriptedAdapters(scripts: Record<string, Script>) {
  const calls: { backend: string; input: GenerateInput }[] = [];
  const adapter: Adapter = (backend, input) => {
    calls.push({ backend: backend.id, input });
    const script = scripts[backend.id];
    if (!script) throw new Error(`No script for ${backend.id}`);
    return script(input);
  };
  const adapters = Object.fromEntries(
    (["copilot", "agy", "claude-cli", "openai", "gemini", "anthropic"] as AdapterName[]).map(
      (name) => [name, adapter],
    ),
  ) as Record<AdapterName, Adapter>;
  return { adapters, calls };
}

export function replies(text: string): Script {
  return async function* () {
    yield { type: "text", text };
  };
}

export function fails(error: Error): Script {
  // eslint-disable-next-line require-yield
  return async function* () {
    throw error;
  };
}
